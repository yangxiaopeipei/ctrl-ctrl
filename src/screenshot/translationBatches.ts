export function screenshotTarget(text: string, target: string): string {
  if (target !== "auto") return target;
  if (/[\u3040-\u30ff\uac00-\ud7af\u1100-\u11ff]/u.test(text)) return "zh";
  return /[\u3400-\u9fff\uf900-\ufaff\u{20000}-\u{3134f}]/u.test(text) ? "en" : "zh";
}

const MAX_BLOCKS = 128;
const MAX_BYTES = 256 * 1024;

export async function translateInBatches(
  blocks: string[],
  translate: (batch: string[]) => Promise<string[]>,
  cancelled: () => boolean,
  completed: string[] = [],
  onProgress?: (completed: string[]) => void,
): Promise<string[]> {
  if (completed.length > blocks.length || completed.some((item) => typeof item !== "string")) {
    throw new Error("已完成的翻译结果无效");
  }
  const encoder = new TextEncoder();
  const output = [...completed];
  let index = completed.length;
  while (index < blocks.length) {
    if (cancelled()) throw new Error("翻译已取消");
    const batch: string[] = [];
    let bytes = 0;
    while (index < blocks.length && batch.length < MAX_BLOCKS) {
      const size = encoder.encode(blocks[index]).length;
      if (size > MAX_BYTES) throw new Error("单段翻译文本过多");
      if (bytes + size > MAX_BYTES) break;
      bytes += size;
      batch.push(blocks[index++]);
    }
    const result = await translate(batch);
    if (cancelled()) throw new Error("翻译已取消");
    if (result.length !== batch.length || result.some((item) => typeof item !== "string")) {
      throw new Error("翻译结果数量不匹配");
    }
    output.push(...result);
    onProgress?.([...output]);
  }
  return output;
}
