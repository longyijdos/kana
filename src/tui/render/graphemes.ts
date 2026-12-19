export type GraphemeSegment = { segment: string; index: number };

export function iterGraphemeSegments(value: string): IterableIterator<GraphemeSegment> {
  const Segmenter = (
    Intl as typeof Intl & {
      Segmenter?: new (
        locale: string,
        options: { granularity: "grapheme" },
      ) => {
        segment(value: string): Iterable<GraphemeSegment>;
      };
    }
  ).Segmenter;

  if (!Segmenter) {
    return codePointSegments(value);
  }

  return new Segmenter("en", { granularity: "grapheme" }).segment(value)[Symbol.iterator]();
}

export function graphemeSegments(value: string): GraphemeSegment[] {
  return Array.from(iterGraphemeSegments(value), ({ segment, index }) => ({ segment, index }));
}

function* codePointSegments(value: string): IterableIterator<GraphemeSegment> {
  let index = 0;

  for (const segment of value) {
    yield { segment, index };
    index += segment.length;
  }
}
