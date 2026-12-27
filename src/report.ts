import { verdictOf, type CheckResult, type LayerResult, type Verdict } from './check.ts';
import type { Finding, Status } from './compare.ts';
import type { Extra, ExtraResult } from './extras.ts';
import { formatColor, isRGBA, type Leaf } from './spec.ts';

export const VERDICTS: Record<Verdict, string> = { pass: '통과', review: '확인 필요', fail: '실패' };
export const STILL_CHANGING = '화면이 10초 넘게 계속 바뀌어 바뀌는 중에 쟀습니다. 결과가 실제와 다를 수 있습니다.';

/** 기준 요소에서 잰 거리라 기준을 함께 알려야 하는 항목 */
export const ORIGIN_PATHS = ['box.x', 'box.y', 'gap'];

export function findingsWith(layers: LayerResult[], wanted: Status) {
  return layers.flatMap(({ id, name, selector, isAutoLinked, findings }) =>
    findings.filter(({ status }) => status === wanted).map((finding) => ({ id, name, selector, isAutoLinked, ...finding })),
  );
}

export function renderReport(result: CheckResult): string {
  const { counts, layers, unmapped, unmappedOther, extras, skippedExtras } = result;
  const lines: string[] = [];
  if (result.isStillChanging) lines.push(`주의: ${STILL_CHANGING}`, '');

  const brokenFonts = findingsWith(layers, 'fail').filter(({ path }) => path === 'typography.fontFamily');
  if (brokenFonts.length > 0) {
    lines.push('폰트부터 확인하세요. 글꼴이 다르면 글자 폭과 줄바꿈도 함께 틀어집니다.');
    for (const { name, design, rendered } of brokenFonts) lines.push(`  ${name}: 시안 ${design}, 화면 ${rendered}`);
    lines.push('');
  }

  for (const { id, name, selector, isAutoLinked, origin, findings } of layers) {
    const failed = findings.filter(({ status }) => status === 'fail');
    if (failed.length === 0) continue;
    lines.push(`실패  ${name} (${id})${isAutoLinked ? ` [자동 연결: ${selector}]` : ''}`);
    for (const finding of failed) lines.push(`  ${describe(finding, origin)}`);
  }

  const list = (title: string, wanted: Status) => {
    const found = findingsWith(layers, wanted).map(({ id, name, path, reason }) => `  ${name} (${id}) ${path}: ${reason}`);
    if (found.length > 0) lines.push(title, ...found);
  };
  list('참고 (이유가 있어 비교하지 않음)', 'note');
  if (skippedExtras.length > 0) lines.push('시안에 없지만 매핑 파일에 이유를 적은 요소', ...skippedExtras.map((skipped) => `  ${describeSkipped(skipped)}`));
  list('미검사 (직접 확인해야 함)', 'unchecked');

  if (unmapped.length > 0) {
    lines.push('연결 안 됨 (직접 확인해야 함)', ...unmapped.map(({ id, name }) => `  ${name} (${id})`));
  }

  if (extras.length > 0) lines.push('시안에 없음 (직접 확인해야 함)', ...extras.map((extra) => `  ${describeExtra(extra)}`));

  lines.push(
    `${VERDICTS[verdictOf(result)]}: 통과 ${counts.pass}, 실패 ${counts.fail}, 미검사 ${counts.unchecked}, 참고 ${counts.note}, ` +
      `자동 연결 ${countAutoLinked(result)}, 연결 안 된 레이어 ${unmapped.length} (빈 묶음 ${unmappedOther}), 시안에 없는 요소 ${extras.length}`,
  );
  return lines.join('\n');
}

export function describeExtra({ selector, text, width, height }: Extra): string {
  return `${selector} (${width}×${height})${text ? ` ${JSON.stringify(text)}` : ''}`;
}

export function describeSkipped({ selector, reason, count }: ExtraResult['skippedExtras'][number]): string {
  return `${selector}: ${reason}${count === 0 ? ' (맞는 요소가 화면에 없음)' : ''}`;
}

export function countAutoLinked({ layers }: CheckResult): number {
  return layers.filter(({ isAutoLinked }) => isAutoLinked).length;
}

export function describe({ path, design, rendered, delta, reason }: Finding, origin: string | undefined): string {
  if (reason) {
    const value = design ?? rendered;
    return `${path}: ${reason}${value === undefined ? '' : ` (${format(value)})`}`;
  }
  const difference = delta === undefined ? '' : ` (${delta > 0 ? '+' : ''}${format(delta)})`;
  const from = origin && ORIGIN_PATHS.includes(path) ? ` [기준: ${origin}]` : '';
  return `${path}: 시안 ${format(design)}, 화면 ${format(rendered)}${difference}${from}`;
}

export function format(value: Leaf | undefined): string {
  if (isRGBA(value)) return formatColor(value);
  return typeof value === 'number' ? String(Math.round(value * 100) / 100) : String(value);
}
