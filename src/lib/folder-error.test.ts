import { describe, expect, it } from "vitest";

import { folderProblem } from "./folder-error";
import { translate, type Translate } from "./i18n";

const en: Translate = (key, vars) => translate("en", key, vars);
const ko: Translate = (key, vars) => translate("ko", key, vars);

const refused = (message: string, code: string) => Object.assign(new Error(message), { code });

describe("folderProblem", () => {
  it("says a missing folder in plain words, without the path", () => {
    const cause = refused("that folder doesn't exist: D:\\nope", "FOLDER_MISSING");
    expect(folderProblem(cause, en)).toBe("That folder doesn't exist.");
    expect(folderProblem(cause, ko)).not.toContain("nope");
  });

  it("covers a file and a relative path", () => {
    expect(folderProblem(refused("x", "NOT_A_FOLDER"), en)).toBe("That path is a file, not a folder.");
    expect(folderProblem(refused("x", "NOT_ABSOLUTE"), en)).toBe("Use the full path of the folder.");
  });

  it("keeps any other message as it is", () => {
    expect(folderProblem(new Error("busy"), en)).toBe("busy");
  });
});
