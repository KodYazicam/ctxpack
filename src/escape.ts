/**
 * Line-oriented display text: a control character is escaped instead of being
 * sent to the terminal. Paths and snippets come from untrusted repositories,
 * where a newline can forge an extra log line and an ANSI escape can move the
 * cursor, retitle the window, or hide text. C1 controls (U+0080–U+009F) are
 * included: ECMA-48 gives them the same meaning as the ESC sequences (CSI is
 * U+009B, OSC is U+009D), and terminals such as WezTerm, tmux, and screen act
 * on them, so a UTF-8 encoded C1 is an escape too. Bidi controls (U+202E and
 * the rest of the Unicode Bidi_Control set) are escaped as well: they reorder
 * the text around them, so a crafted file name can display as a different
 * name in a terminal, an editor, or the chat window the pack is pasted into
 * (the Trojan Source class, CVE-2021-42574). The Unicode line and paragraph
 * separators (U+2028, U+2029) are escaped like a newline: some terminals,
 * editors, and markdown renderers break the line on them.
 */
/**
 * Git's C-style quoting for a raw path name: printable ASCII is kept, `"` and
 * `\` are escaped, the usual control characters get their short escapes, and
 * every other byte (including each byte of a non-ASCII sequence) is written as
 * an octal `\ooo`. This is the display form for a name that is not valid UTF-8:
 * the exact bytes stay visible and nothing is interpreted by a terminal.
 */
export function quotePathBytes(name: Buffer): string {
  let quoted = '"';
  for (const byte of name) {
    switch (byte) {
      case 0x07:
        quoted += "\\a";
        break;
      case 0x08:
        quoted += "\\b";
        break;
      case 0x09:
        quoted += "\\t";
        break;
      case 0x0a:
        quoted += "\\n";
        break;
      case 0x0b:
        quoted += "\\v";
        break;
      case 0x0c:
        quoted += "\\f";
        break;
      case 0x0d:
        quoted += "\\r";
        break;
      case 0x22:
        quoted += '\\"';
        break;
      case 0x5c:
        quoted += "\\\\";
        break;
      default:
        quoted +=
          byte < 0x20 || byte >= 0x7f ? `\\${byte.toString(8).padStart(3, "0")}` : String.fromCharCode(byte);
    }
  }
  return `${quoted}"`;
}

/**
 * Inverse of [quotePathBytes]: parse git's C-style quoted form back into the
 * exact bytes. Returns null when the text is not a complete quoted string
 * (no surrounding quotes or a trailing escape). A character that is not part
 * of an escape is kept as its UTF-8 bytes, so a hand-written quoted name with
 * literal non-ASCII text still round-trips. Text is consumed by code point,
 * not by UTF-16 code unit: an astral character (an emoji, a musical symbol) is
 * one surrogate pair, and encoding each half on its own produced two U+FFFD.
 */
export function unquotePathBytes(text: string): Buffer | null {
  if (text.length < 2 || text[0] !== '"' || text[text.length - 1] !== '"') return null;
  const body = text.slice(1, -1);
  const bytes: number[] = [];
  // UTF-8 bytes of the character at `index`, moving past a whole surrogate
  // pair. A lone surrogate encodes as U+FFFD, which is all Buffer can do.
  const pushChar = (index: number): number => {
    const symbol = String.fromCodePoint(body.codePointAt(index) as number);
    bytes.push(...Buffer.from(symbol, "utf8"));
    return symbol.length - 1;
  };
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch !== "\\") {
      i += pushChar(i);
      continue;
    }
    i += 1;
    const escaped = body[i];
    if (escaped === undefined) return null;
    switch (escaped) {
      case "a":
        bytes.push(0x07);
        break;
      case "b":
        bytes.push(0x08);
        break;
      case "t":
        bytes.push(0x09);
        break;
      case "n":
        bytes.push(0x0a);
        break;
      case "v":
        bytes.push(0x0b);
        break;
      case "f":
        bytes.push(0x0c);
        break;
      case "r":
        bytes.push(0x0d);
        break;
      case '"':
      case "\\":
        bytes.push(escaped.charCodeAt(0));
        break;
      default:
        if (escaped >= "0" && escaped <= "7") {
          let octal = escaped;
          while (
            octal.length < 3 &&
            body[i + 1] !== undefined &&
            body[i + 1] >= "0" &&
            body[i + 1] <= "7"
          ) {
            octal += body[(i += 1)];
          }
          bytes.push(parseInt(octal, 8) & 0xff);
        } else {
          i += pushChar(i);
        }
    }
  }
  return Buffer.from(bytes);
}

export function escapeControlChars(text: string): string {
  return text.replace(
    /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2028\u2029\u2066-\u2069]/g,
    (ch) => {
    switch (ch) {
      case "\n":
        return "\\n";
      case "\r":
        return "\\r";
      case "\t":
        return "\\t";
      default:
        return `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`;
    }
  });
}
