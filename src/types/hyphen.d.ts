/** TeX hyphenation patterns (the "hyphen" package ships no types). */
declare module "hyphen/en-us" {
  export function hyphenateSync(text: string, options?: { hyphenChar?: string; minWordLength?: number }): string;
}
