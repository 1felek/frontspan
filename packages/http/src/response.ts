// Compare decimal values, not spellings: e.g. 0.10, 1e-1 and 0.1 agree.
function decimal(token: string): string {
  const exponentAt = token.search(/[eE]/u);
  const mantissa = exponentAt < 0 ? token : token.slice(0, exponentAt);
  const magnitude = mantissa.startsWith("-") ? mantissa.slice(1) : mantissa;
  const dot = magnitude.indexOf(".");
  const fraction = dot < 0 ? 0 : magnitude.length - dot - 1;
  const digits = magnitude.replace(".", "").replace(/^0+/u, "");
  if (!digits) return mantissa.startsWith("-") ? "-0" : "0";
  let end = digits.length;
  while (digits.charCodeAt(end - 1) === 48) end--;
  const significant = digits.slice(0, end);
  const exponent = exponentAt < 0 ? 0 : Number(token.slice(exponentAt + 1));
  return `${mantissa.startsWith("-") ? "-" : ""}${significant}e${exponent - fraction + (digits.length - significant.length)}`;
}

const numberCharacter = (code: number) =>
  (code >= 48 && code <= 57) ||
  code === 45 ||
  code === 43 ||
  code === 46 ||
  code === 69 ||
  code === 101;

export function decodeJson(text: string): unknown {
  const data: unknown = JSON.parse(text);
  // Native JSON.parse owns the grammar. Walk token boundaries after it succeeds
  // so mandatory validators never receive an overflowed or rounded wire number.
  // Skipping string tokens also avoids interpreting quoted digits or escapes.
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 34) {
      while (text.charCodeAt(++i) !== 34) {
        if (text.charCodeAt(i) === 92) i++;
      }
    } else if (code === 45 || (code >= 48 && code <= 57)) {
      const start = i;
      while (numberCharacter(text.charCodeAt(i + 1))) i++;
      const token = text.slice(start, i + 1);
      const value = Number(token);
      if (
        !Number.isFinite(value) ||
        decimal(token) !== decimal(Object.is(value, -0) ? "-0" : String(value))
      )
        throw new SyntaxError(
          "Response number cannot round-trip as a JSON number.",
        );
    }
  }
  return data;
}
