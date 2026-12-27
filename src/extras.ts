import type { CDPSession, Page } from 'playwright';

import type { Rect } from './measure.ts';

/** 화면에는 보이는데 시안에 없는 요소 */
export interface Extra {
  /** 매핑 파일의 extras에 그대로 적을 수 있다. */
  selector: string;
  /** 요소에 담긴 글자 */
  text: string;
  width: number;
  height: number;
}

type Kind = 'text' | 'graphic' | 'box';

/** 연결되지 않은 레이어가 시안에서 차지한 자리. 시안 전체의 왼쪽 위에서 잰다. */
export interface Area extends Rect {
  /** whole은 안쪽까지 비교하지 않기로 한 레이어 */
  kind: Kind | 'whole';
}

/** 레이어와 연결된 요소 */
export interface Linked {
  key: number;
  design: Rect;
  /** 요소의 안쪽에서 시안에 있는 것으로 볼 범위. text는 글자만, whole은 전부다. */
  covers: 'nothing' | 'text' | 'whole';
}

export interface ExtraSearch {
  /** 시안 전체와 연결된 요소의 key */
  root: number;
  linked: Linked[];
  areas: Area[];
  /** 일부러 넣은 요소의 셀렉터 → 이유 */
  reasons: Record<string, string>;
}

export interface ExtraResult {
  extras: Extra[];
  /** 매핑 파일에 이유를 적어 알리지 않은 요소. count가 0이면 셀렉터와 맞는 요소가 없다. */
  skippedExtras: { selector: string; reason: string; count: number }[];
}

interface Candidate {
  selector: string;
  text: string;
  kind: Kind;
  /** 연결된 요소를 감싸고 있는지 */
  isWrapper: boolean;
  /** 찾은 요소의 순번. 가상 요소면 그것이 붙은 요소다. */
  index: number;
  /** 브라우저 창에서 잰 자리. 가상 요소의 자리는 페이지 안에서 잴 수 없다. */
  place: Rect | 'before' | 'after';
  /** 조상이 잘라내고 남은, 보이는 범위 */
  clip: Rect;
  /** 창의 자리에 더하면 시안의 자리가 되는 거리. 연결된 가장 가까운 조상에서 잰 것과 시안 전체에서 잰 것이다. */
  shifts: { x: number; y: number }[];
}

const PSEUDO = /::(before|after)$/;

/** 시안 전체와 연결된 요소 안에서, 눈에 보이지만 어느 레이어도 아닌 가장 바깥 요소를 찾는다. */
export async function findExtras(page: Page, cdp: CDPSession, { root, linked, areas, reasons }: ExtraSearch): Promise<ExtraResult> {
  const skippedExtras: ExtraResult['skippedExtras'] = [];
  for (const [selector, reason] of Object.entries(reasons)) {
    const [pseudo = ''] = PSEUDO.exec(selector) ?? [];
    const count = await page.locator(selector.replace(PSEUDO, '')).evaluateAll((elements, pseudo) => {
      const store = globalThis as typeof globalThis & { __pxlintSkipped?: Map<Element, string[]> };
      store.__pxlintSkipped ??= new Map();
      for (const element of elements) store.__pxlintSkipped.set(element, [...(store.__pxlintSkipped.get(element) ?? []), pseudo]);
      return elements.length;
    }, pseudo);
    skippedExtras.push({ selector, reason, count });
  }

  const extras: (Extra & { index: number; isPseudo: boolean })[] = [];
  const remaining = new Set(areas);
  // 감싼 요소의 칠은 안쪽 요소에 연결된 레이어의 것일 수 있다.
  const boxes = linked.filter(({ covers }) => covers !== 'text').map(({ design }): Area => ({ ...design, kind: 'box' }));
  for (const { selector, text, kind, isWrapper, index, place, clip, shifts } of await page.evaluate(findCandidates, { root, linked })) {
    const isPseudo = typeof place === 'string';
    const rect = isPseudo ? await pseudoRect(cdp, index, place) : place;
    if (!rect) continue;
    const shown = overlapOf(rect, clip);
    if (shown.width <= 0 || shown.height <= 0 || (shown.width <= 1 && shown.height <= 1)) continue;
    // 조상이 폭이 다른 요소에 연결되어 있으면 그 조상에서 잰 자리는 틀릴 수 있다.
    const closest = (areas: Area[]) =>
      shifts.flatMap(({ x, y }) => closestArea({ ...rect, x: rect.x + x, y: rect.y + y, kind }, areas) ?? [])[0];
    if (isWrapper && kind !== 'text' && closest(boxes)) continue;
    const area = closest([...remaining]);
    if (!area) extras.push({ selector, text, width: Math.round(rect.width), height: Math.round(rect.height), index, isPseudo });
    // 레이어 하나로 요소 여럿을 설명하지 않는다. 아이콘은 요소 여러 개로 그리기도 한다.
    else if (area.kind === 'text' || area.kind === 'box') remaining.delete(area);
  }
  const covered = new Set(await page.evaluate(findCovered, extras.filter(({ isPseudo }) => !isPseudo).map(({ index }) => index)));
  return {
    extras: extras
      .filter(({ index, isPseudo }) => isPseudo || !covered.has(index))
      .map(({ selector, text, width, height }) => ({ selector, text, width, height })),
    skippedExtras,
  };
}

/** 가상 요소가 화면에 그려지지 않았으면 undefined다. <input>과 <br>은 스타일만 있고 그려지지 않는다. */
async function pseudoRect(cdp: CDPSession, index: number, type: 'before' | 'after'): Promise<Rect | undefined> {
  const { result } = await cdp.send('Runtime.evaluate', { expression: `globalThis.__pxlintFound[${index}]` });
  if (!result.objectId) throw new Error(`::${type}가 붙은 요소를 찾을 수 없습니다`);
  const { node } = await cdp.send('DOM.describeNode', { objectId: result.objectId });
  const pseudo = node.pseudoElements?.find(({ pseudoType }) => pseudoType === type);
  if (!pseudo) return undefined;
  const box = await cdp.send('DOM.getBoxModel', { backendNodeId: pseudo.backendNodeId }).catch((error: Error) => {
    if (error.message.includes('Could not compute box model')) return undefined;
    throw error;
  });
  if (!box) return undefined;
  const xs = box.model.border.filter((_, i) => i % 2 === 0);
  const ys = box.model.border.filter((_, i) => i % 2 === 1);
  const [x, y] = [Math.min(...xs), Math.min(...ys)];
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

// 자동 연결에서 도형을 찾을 때와 같은 거리
const NEAR = 16;

/** 연결되지 않은 레이어 중 이 요소일 만한 것. 그 레이어는 '연결 안 됨'으로 따로 알리므로 조금 어긋나도 같은 것으로 본다. */
function closestArea(element: Rect & { kind: Kind }, areas: Area[]): Area | undefined {
  const distance = (area: Area) => Math.abs(element.x - area.x) + Math.abs(element.y - area.y);
  return areas.filter((area) => isSame(element, area)).sort((a, b) => distance(a) - distance(b))[0];
}

function isSame(element: Rect & { kind: Kind }, area: Area): boolean {
  const centerX = element.x + element.width / 2 - area.x;
  const centerY = element.y + element.height / 2 - area.y;
  const isInside = centerX >= 0 && centerX <= area.width && centerY >= 0 && centerY <= area.height;
  if (area.kind === 'whole') return isInside;
  const start = Math.abs(element.x - area.x);
  if (element.kind === 'text' && area.kind === 'text') {
    // 내용이 달라 폭이 달라져도 왼쪽, 가운데, 오른쪽 중 한 곳은 맞는다.
    const end = Math.abs(element.x + element.width - area.x - area.width);
    const isAligned = Math.min(start, end, Math.abs(centerX - area.width / 2)) <= NEAR;
    return isAligned && Math.abs(centerY - area.height / 2) <= Math.max(element.height, area.height);
  }
  if (area.kind === 'graphic' && isInside && element.width <= area.width + 1 && element.height <= area.height + 1) return true;
  if (element.kind === 'text' || area.kind === 'text') return false;
  const resized = Math.abs(element.width - area.width) + Math.abs(element.height - area.height);
  if (start + Math.abs(element.y - area.y) + resized < NEAR) return true;
  const { width, height } = overlapOf(element, area);
  return width > 0 && height > 0 && width * height >= Math.max(element.width * element.height, area.width * area.height) / 2;
}

/** 겹치지 않으면 폭이나 높이가 0 이하다. */
function overlapOf(a: Rect, b: Rect): Rect {
  const [x, y] = [Math.max(a.x, b.x), Math.max(a.y, b.y)];
  return { x, y, width: Math.min(a.x + a.width, b.x + b.width) - x, height: Math.min(a.y + a.height, b.y + b.height) - y };
}

interface Context {
  /** 잘리지 않는 범위. absolute와 fixed는 기준이 되는 조상보다 안쪽에 있는 상자에는 잘리지 않는다. */
  clips: { flow: Rect; absolute: Rect; fixed: Rect };
  shifts: Candidate['shifts'];
  isShown: boolean;
  /** 글자 레이어와 연결된 요소의 안쪽인지 */
  isInText: boolean;
}

// 브라우저 안에서 실행되므로 이 함수 밖의 값은 쓸 수 없다.
function findCandidates({ root, linked }: Pick<ExtraSearch, 'root' | 'linked'>): Candidate[] {
  const store = globalThis as typeof globalThis & {
    __pxlintMeasured?: Element[];
    __pxlintSkipped?: Map<Element, string[]>;
    __pxlintFound?: Element[];
  };
  const measured = store.__pxlintMeasured!;
  const skippedParts = store.__pxlintSkipped ?? new Map<Element, string[]>();
  const found = (store.__pxlintFound = [] as Element[]);

  // Shadow DOM까지 화면에 그려지는 순서로 오르내린다.
  const parentOf = (element: Element): Element | null => {
    if (element.assignedSlot) return element.assignedSlot;
    const parent = element.parentNode;
    return parent instanceof ShadowRoot ? parent.host : element.parentElement;
  };
  const childNodesOf = (element: Element): Node[] => {
    if (element.shadowRoot) return [...element.shadowRoot.childNodes];
    const assigned = element instanceof HTMLSlotElement ? element.assignedNodes() : [];
    return assigned.length > 0 ? assigned : [...element.childNodes];
  };

  const links = new Map<Element, Omit<Linked, 'key'>>();
  const wrappers = new Set<Element>();
  const ranks = ['nothing', 'text', 'whole'] as const;
  for (const { key, design, covers } of linked) {
    const element = measured[key]!;
    const link = links.get(element) ?? { design, covers };
    links.set(element, { design: link.design, covers: ranks[Math.max(ranks.indexOf(covers), ranks.indexOf(link.covers))]! });
    for (let node = parentOf(element); node; node = parentOf(node)) wrappers.add(node);
  }

  const isClear = (color: string) => /^rgba\(.*, 0\)$|\/ 0\)$/.test(color);
  const isPainted = (style: CSSStyleDeclaration, behind: Element | null): boolean => {
    if (style.backgroundImage !== 'none') return true;
    const hasShadow = style.boxShadow.split(/,\s*(?![^(]*\))/).some((shadow) => {
      const [color = ''] = /^[a-z-]+\([^)]*\)/.exec(shadow) ?? [];
      return color !== '' && !isClear(color) && /[1-9]/.test(shadow.slice(color.length));
    });
    const hasBorder = ['top', 'right', 'bottom', 'left'].some(
      (side) => parseFloat(style.getPropertyValue(`border-${side}-width`)) > 0 && !isClear(style.getPropertyValue(`border-${side}-color`)),
    );
    const hasOutline = style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0 && !isClear(style.outlineColor);
    if (hasShadow || hasBorder || hasOutline) return true;
    if (isClear(style.backgroundColor)) return false;
    let node = behind;
    while (node && isClear(getComputedStyle(node).backgroundColor)) node = parentOf(node);
    return style.backgroundColor !== (node ? getComputedStyle(node).backgroundColor : 'rgb(255, 255, 255)');
  };
  const isTextClear = (style: CSSStyleDeclaration) => isClear(style.webkitTextFillColor);

  const shorten = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, 40);
  const ownText = (element: Element): { rect: Rect; text: string } | undefined => {
    const nodes = childNodesOf(element).filter(({ nodeType, textContent }) => nodeType === Node.TEXT_NODE && textContent?.trim());
    const rects = nodes.flatMap((node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return [...range.getClientRects()].filter(({ width }) => width > 0);
    });
    if (rects.length === 0) return undefined;
    const x = Math.min(...rects.map(({ left }) => left));
    const y = Math.min(...rects.map(({ top }) => top));
    const width = Math.max(...rects.map(({ right }) => right)) - x;
    const height = Math.max(...rects.map(({ bottom }) => bottom)) - y;
    return { rect: { x, y, width, height }, text: shorten(nodes.map(({ textContent }) => textContent).join(' ')) };
  };

  const pathOf = (element: Element): string => {
    if (element === document.documentElement) return 'html';
    const steps: string[] = [];
    for (let node = element; node !== document.documentElement; ) {
      const parent = node.parentNode as Element | ShadowRoot;
      const step = node === document.body ? 'body' : `${CSS.escape(node.localName)}:nth-child(${[...parent.children].indexOf(node) + 1})`;
      const isInShadow = parent instanceof ShadowRoot;
      steps.unshift(`${isInShadow ? ' >> ' : ' > '}${step}`);
      node = isInShadow ? parent.host : parent;
    }
    return steps.join('').replace(/^ > /, '');
  };

  const cut = (a: Rect, b: Rect): Rect => {
    const [x, y] = [Math.max(a.x, b.x), Math.max(a.y, b.y)];
    return { x, y, width: Math.min(a.x + a.width, b.x + b.width) - x, height: Math.min(a.y + a.height, b.y + b.height) - y };
  };
  const rectOf = (element: Element): Rect => {
    const { x, y, width, height } = element.getBoundingClientRect();
    return { x, y, width, height };
  };
  const clipFor = ({ position }: CSSStyleDeclaration, { flow, absolute, fixed }: Context['clips']): Rect =>
    position === 'fixed' ? fixed : position === 'absolute' ? absolute : flow;
  const clipsIn = (element: Element, style: CSSStyleDeclaration, clips: Context['clips']): Context['clips'] => {
    const own = clipFor(style, clips);
    const isCut = style.overflowX !== 'visible' && style.display !== 'contents' && element !== document.body;
    const flow = isCut ? cut(own, rectOf(element)) : own;
    const holdsFixed = [style.transform, style.filter, style.perspective, style.backdropFilter].some((value) => value && value !== 'none');
    return {
      flow,
      absolute: holdsFixed || style.position !== 'static' ? flow : clips.absolute,
      fixed: holdsFixed ? flow : clips.fixed,
    };
  };

  const candidates: Candidate[] = [];
  const add = (element: Element, candidate: Omit<Candidate, 'index'>) => candidates.push({ ...candidate, index: found.push(element) - 1 });

  const addPseudos = (element: Element, { clips, shifts }: Context) => {
    for (const type of ['before', 'after'] as const) {
      const style = getComputedStyle(element, `::${type}`);
      if (['none', 'normal'].includes(style.content) || ['none', 'contents'].includes(style.display)) continue;
      if (style.visibility !== 'visible' || Number(style.opacity) === 0 || skippedParts.get(element)?.includes(`::${type}`)) continue;
      // "/" 뒤는 화면 낭독기에만 읽어 주는 글자다.
      const content = style.content.replace(/ \/ ".*"$/s, '');
      const isImage = /(url|gradient|image-set)\(/.test(content);
      const text = isImage || isTextClear(style) ? '' : shorten(content.replace(/"((?:[^"\\]|\\.)*)"/g, '$1'));
      const isBox = isImage || isPainted(style, element);
      if (!isBox && !text) continue;
      const selector = `${pathOf(element)}::${type}`;
      add(element, { selector, text, kind: isBox ? 'box' : 'text', isWrapper: false, place: type, clip: clipFor(style, clips), shifts });
    }
  };

  const visit = (element: Element, context: Context) => {
    const link = links.get(element);
    // Next.js 개발 서버가 화면에 띄우는 배지는 만든 화면이 아니다.
    if (element.localName === 'nextjs-portal') return;
    if (link?.covers === 'whole' || skippedParts.get(element)?.includes('')) return;
    const style = getComputedStyle(element);
    if (/^inset\((100|50)%\)$/.test(style.clipPath)) return;
    const isShown = style.display === 'contents' ? context.isShown : element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    const isInText = context.isInText || link?.covers === 'text';
    const isWrapper = wrappers.has(element);
    const clips = clipsIn(element, style, context.clips);
    const { shifts } = context;
    const rect = rectOf(element);

    if (isShown) {
      const isGraphic = element.matches('img, svg, canvas, video');
      const isControl = element.matches('iframe, input, select, textarea, progress, meter, object, embed, audio');
      const isBox = !link && style.display !== 'contents' && (isGraphic || isControl || isPainted(style, parentOf(element)));
      const clip = clipFor(style, context.clips);
      const { width, height } = cut(rect, clip);
      if (isBox && width > 0 && height > 0 && (width > 1 || height > 1)) {
        const text = shorten(element.textContent ?? '');
        add(element, { selector: pathOf(element), text, kind: isGraphic ? 'graphic' : 'box', isWrapper, place: rect, clip, shifts });
        if (!isWrapper) return;
      }
      const own = isInText || isTextClear(style) ? undefined : ownText(element);
      if (own) {
        add(element, { selector: pathOf(element), text: own.text, kind: 'text', isWrapper, place: own.rect, clip: clips.flow, shifts });
        if (!link && !isWrapper) return;
      }
    }
    if (element.localName === 'svg') return;
    const inner = {
      clips,
      shifts: link ? [{ x: link.design.x - rect.x, y: link.design.y - rect.y }, whole] : shifts,
      isShown,
      isInText,
    };
    if (isShown) addPseudos(element, inner);
    for (const child of childNodesOf(element)) if (child instanceof Element) visit(child, inner);
  };

  const rootElement = measured[root]!;
  const { x, y } = rootElement.getBoundingClientRect();
  const { design } = links.get(rootElement)!;
  const whole = { x: design.x - x, y: design.y - y };
  // 높이가 창에 맞춰진 요소 밖으로 내용이 넘쳐도 스크롤하면 보인다.
  const { scrollWidth, scrollHeight } = document.documentElement;
  const area = { x: -scrollX, y: -scrollY, width: scrollWidth, height: scrollHeight };
  const context = { clips: { flow: area, absolute: area, fixed: area }, shifts: [whole], isShown: true, isInText: false };
  if (rootElement !== document.documentElement) visit(rootElement, context);
  else {
    links.set(document.body, links.get(document.body) ?? { design, covers: 'nothing' });
    visit(document.body, context);
  }
  return candidates;
}

/**
 * 불투명한 다른 요소에 완전히 가려진 요소의 순번을 돌려준다.
 * 창 안에 들어온 자리만 확인할 수 있어 스크롤하므로, 자리를 모두 잰 뒤에 부른다.
 */
// 브라우저 안에서 실행되므로 이 함수 밖의 값은 쓸 수 없다.
function findCovered(indexes: number[]): number[] {
  const { __pxlintFound: found } = globalThis as typeof globalThis & { __pxlintFound?: Element[] };
  // pointer-events가 none인 요소는 좌표로 찾을 수 없다.
  const style = document.createElement('style');
  style.textContent = '* { pointer-events: auto !important }';
  document.head.append(style);
  const isOpaque = (element: Element) => {
    if (!/^rgb\(/.test(getComputedStyle(element).backgroundColor)) return false;
    for (let node: Element | null = element; node; node = node.parentElement) if (Number(getComputedStyle(node).opacity) < 1) return false;
    return true;
  };
  return indexes.filter((index) => {
    const element = found![index]!;
    element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const { left, top, width, height } = element.getBoundingClientRect();
    const scope = element.getRootNode() as Document | ShadowRoot;
    const points = [0.5, 0.1, 0.9].flatMap((x) => [0.5, 0.1, 0.9].map((y) => scope.elementsFromPoint(left + width * x, top + height * y)));
    return points.every((stack) => {
      const own = stack.findIndex((hit) => element.contains(hit));
      return own > 0 && stack.slice(0, own).some(isOpaque);
    });
  });
}
