import { describe, expect, test } from "bun:test";
import { DEFAULT_SETTINGS, normalise, resolveSettings } from "./settings";
import { State } from "./state";

describe("settings", () => {
  test("defaults keep every module on", () => {
    expect(DEFAULT_SETTINGS).toEqual({
      articles: true,
      archiveOnFinish: true,
      highlightsToKarakeep: true,
      covers: true,
      webhook: true,
      folders: "two-way",
      tags: "one-way",
      tagsHuman: true,
      tagsAi: true,
      tagsLists: true,
    });
  });

  test("env replaces the default, a stored value replaces the env", () => {
    const r = resolveSettings(
      { KR_COVERS: "off", KR_WEBHOOK: "off" },
      { webhook: "on", archive_on_finish: "false" },
    );
    expect(r.settings).toMatchObject({ covers: false, webhook: true, archiveOnFinish: false });
    expect(r.sources).toMatchObject({
      covers: "env",
      webhook: "stored",
      archive_on_finish: "stored",
      articles: "default",
    });
  });

  test("a bad env value is a configuration error", () => {
    expect(() => resolveSettings({ KR_ARTICLES: "maybe" }, {})).toThrow("KR_ARTICLES");
  });

  test("a bad or unknown stored value is skipped and reported, not fatal", () => {
    const r = resolveSettings({ KR_COVERS: "off" }, { covers: "maybe", colour: "blue" });
    expect(r.settings.covers).toBe(false);
    expect(r.sources.covers).toBe("env");
    expect(r.invalid.map((i) => i.name).sort()).toEqual(["colour", "covers"]);
  });

  test("normalise accepts the usual spellings and rejects the rest", () => {
    expect(normalise("covers", "TRUE")).toBe("on");
    expect(normalise("covers", "0")).toBe("off");
    expect(() => normalise("covers", "sometimes")).toThrow();
  });

  test("folders takes a mode, not on/off", () => {
    expect(resolveSettings({ KR_FOLDERS: "One-Way" }, {}).settings.folders).toBe("one-way");
    expect(normalise("folders", "OFF")).toBe("off");
    expect(() => normalise("folders", "on")).toThrow("two-way");
    expect(resolveSettings({}, { folders: "sideways" }).invalid[0]?.name).toBe("folders");
  });

  test("stored values persist in the state database and can be dropped", () => {
    const s = new State(":memory:");
    s.setSetting("covers", "off", 1);
    s.setSetting("covers", "on", 2);
    expect(s.storedSettings()).toEqual({ covers: "on" });
    expect(s.unsetSetting("covers")).toBe(true);
    expect(s.unsetSetting("covers")).toBe(false);
    expect(s.storedSettings()).toEqual({});
  });
});
