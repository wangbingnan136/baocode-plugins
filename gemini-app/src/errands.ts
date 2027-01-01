// Gemini's own subagents run in the cloud, where they see nothing of this Mac. For work here it sends for a colleague
// instead: another chat of its kind in the same folder. It does so by a tag in its reply.

/** What a colleague is to do. */
export interface Errand {
  /** Who is to do it: the same name is the same chat. */
  name: string;
  task: string;
}

const TAG = '<colleague name="';

/** What Gemini writes to send for a colleague. */
export const tagFor = ({ name, task }: Errand) => `${TAG}${name}">${task}</colleague>`;

/** Code, where a tag is only spoken of, or an errand. The last of either may not be closed yet. */
const PARTS = /^[ \t]*```[^]*?(?:^[ \t]*```[ \t]*$|$(?![^]))|(?<!`)<colleague name="([^"]*)">([^]*?)(?:<\/colleague>|$(?![^]))/gm;

/** What a reply says, and the errands in it. */
export function takeApart(text: string): { said: string; errands: Errand[] } {
  const errands: Errand[] = [];
  const said = text.replace(PARTS, (whole, name?: string, task = "") => {
    if (name === undefined) return whole;
    errands.push({ name, task: task.trim() });
    return "";
  });
  // The tag itself comes in pieces.
  const end = said.slice(said.lastIndexOf("<"));
  const begun = end.startsWith("<") && (TAG.startsWith(end) || end.startsWith(TAG));
  return { said: (begun ? said.slice(0, -end.length) : said).trimEnd(), errands };
}
