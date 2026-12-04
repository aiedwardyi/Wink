import type { Extension } from "mdast-util-from-markdown";

const BACKSLASH_PATH = /^[a-zA-Z]:\\/;

// CommonMark reads "\." in a link target as an escaped ".", so "C:\Users\me\.orbit"
// became "C:\Users\me.orbit"; a path whose backslashes are separators keeps the target exactly as written.
// A forward-slash path keeps CommonMark's reading, so "C:/a/Export\(1\)" and "C:/a/R&amp;D" mean "Export(1)" and "R&D".
export const windowsPathLinks: Extension = {
  exit: {
    resourceDestination(token) {
      const target = this.sliceSerialize(token).replace(/^<(.*)>$/, "$1");
      const node = this.stack.at(-1);
      if ((node?.type === "link" || node?.type === "image") && BACKSLASH_PATH.test(target)) node.url = target;
    },
  },
};
