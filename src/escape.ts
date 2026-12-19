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
