import { describe, expect, test } from "bun:test";
import { DEFAULT_SETTINGS, normalise, resolveSettings } from "./settings";
import { State } from "./state";

describe("settings", () => {
  test("defaults keep every module on except archive_on_finish", () => {
    expect(DEFAULT_SETTINGS).toEqual({
      articles: true,
      archiveOnFinish: false,
      highlightsToKarakeep: true,
      covers: true,
      webhook: true,
      folders: "two-way",
      tags: "one-way",
      tagsHuman: true,
      tagsAi: true,
      tagsLists: true,
      syncQuery: "#article or #to-readest",
      overrideTag: "to-readest",
      excludeDomains: ["x.com", "twitter.com", "github.com", "youtube.com", "youtu.be"],
    });
  });

  test("env replaces the default, a stored value replaces the env", () => {
    const r = resolveSettings(
      { KR_COVERS: "off", KR_WEBHOOK: "off" },
      { webhook: "on", archive_on_finish: "true" },
    );
    expect(r.settings).toMatchObject({ covers: false, webhook: true, archiveOnFinish: true });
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

  test("tags takes a mode, one-way unless asked", () => {
    expect(normalise("tags", "Two-Way")).toBe("two-way");
    expect(() => normalise("tags", "on")).toThrow("two-way");
  });

  test("folders takes a mode, not on/off", () => {
    expect(resolveSettings({ KR_FOLDERS: "One-Way" }, {}).settings.folders).toBe("one-way");
    expect(normalise("folders", "OFF")).toBe("off");
    expect(() => normalise("folders", "on")).toThrow("two-way");
    expect(resolveSettings({}, { folders: "sideways" }).invalid[0]?.name).toBe("folders");
  });

  test("the filter settings take a query, a tag and a host list", () => {
    const r = resolveSettings(
      { KR_SYNC_QUERY: " #substack ", KR_EXCLUDE_DOMAINS: "Example.com, news.example.org" },
      { override_tag: "#keep" },
    );
    expect(r.settings).toMatchObject({
      syncQuery: "#substack",
      overrideTag: "keep",
      excludeDomains: ["example.com", "news.example.org"],
    });
    expect(normalise("exclude_domains", "none")).toBe("none");
    expect(normalise("exclude_domains", "a.com b.com,a.com")).toBe("a.com,b.com");
    expect(() => normalise("exclude_domains", "not a host!")).toThrow();
    expect(() => normalise("override_tag", "two words")).toThrow();
    expect(() => normalise("sync_query", "   ")).toThrow();
    expect(resolveSettings({}, { exclude_domains: "none" }).settings.excludeDomains).toEqual([]);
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
