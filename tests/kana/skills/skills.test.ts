import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createKanaAgent,
  DEFAULT_KANA_CONFIG,
  formatKanaSkillInvocation,
  formatKanaSkillsForPrompt,
  getKanaConfigPaths,
  loadKanaSkillActivations,
  loadKanaSkills,
  saveEnabledGlobalSkillNames,
} from "@/kana";
import { buildKanaPromptAssembly } from "../../../src/kana/prompt";
import { createKanaSkillStore } from "../../../src/kana/skills/store";

const tempDirs: string[] = [];

afterEach(() => {
  for (const tempDir of tempDirs.splice(0)) {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

describe("Kana skills", () => {
  test("loads a valid SKILL.md file", () => {
    const root = createTempDir();
    writeSkill(
      path.join(root, "valid-skill", "SKILL.md"),
      [
        "---",
        "name: valid-skill",
        "description: Helps with a test workflow.",
        "---",
        "Use this skill.",
        "",
      ].join("\n"),
    );

    const { skills, diagnostics } = loadKanaSkills({ includeDefaults: false, skillPaths: [root] });

    expect(diagnostics).toEqual([]);
    expect(skills).toEqual([
      {
        name: "valid-skill",
        description: "Helps with a test workflow.",
        filePath: path.join(root, "valid-skill", "SKILL.md"),
        baseDir: path.join(root, "valid-skill"),
      },
    ]);
  });

  test("skips skills without descriptions", () => {
    const root = createTempDir();
    writeSkill(
      path.join(root, "missing-description", "SKILL.md"),
      ["---", "name: missing-description", "---", "No metadata.", ""].join("\n"),
    );

    const { skills, diagnostics } = loadKanaSkills({ includeDefaults: false, skillPaths: [root] });

    expect(skills).toEqual([]);
    expect(diagnostics).toEqual([
      {
        type: "warning",
        code: "invalid_metadata",
        message: "description is required",
        path: path.join(root, "missing-description", "SKILL.md"),
      },
    ]);
  });

  test("warns but still loads skills with invalid names", () => {
    const root = createTempDir();
    writeSkill(
      path.join(root, "bad-name", "SKILL.md"),
      ["---", "name: Bad_Name", "description: Still useful.", "---", "Use this skill.", ""].join(
        "\n",
      ),
    );

    const { skills, diagnostics } = loadKanaSkills({ includeDefaults: false, skillPaths: [root] });

    expect(skills.map((skill) => skill.name)).toEqual(["Bad_Name"]);
    expect(diagnostics).toEqual([
      {
        type: "warning",
        code: "invalid_metadata",
        message: "name contains invalid characters",
        path: path.join(root, "bad-name", "SKILL.md"),
      },
    ]);
  });

  test("loads nested skills and stops at a directory root SKILL.md", () => {
    const root = createTempDir();
    writeSkill(
      path.join(root, "nested", "child-skill", "SKILL.md"),
      ["---", "name: child-skill", "description: Child skill.", "---", "Use child.", ""].join("\n"),
    );
    writeSkill(
      path.join(root, "root-preferred", "SKILL.md"),
      ["---", "name: root-preferred", "description: Root skill.", "---", "Use root.", ""].join(
        "\n",
      ),
    );
    writeSkill(
      path.join(root, "root-preferred", "ignored", "SKILL.md"),
      ["---", "name: ignored", "description: Ignored skill.", "---", "Should not load.", ""].join(
        "\n",
      ),
    );

    const { skills } = loadKanaSkills({ includeDefaults: false, skillPaths: [root] });

    expect(skills.map((skill) => skill.name)).toEqual(["child-skill", "root-preferred"]);
  });

  test("ignores markdown files that are not named SKILL.md", () => {
    const root = createTempDir();
    writeSkill(
      path.join(root, "review.md"),
      [
        "---",
        "name: review",
        "description: Should not load.",
        "---",
        "This is not a skill file.",
        "",
      ].join("\n"),
    );
    writeSkill(
      path.join(root, "valid", "SKILL.md"),
      ["---", "name: valid", "description: Should load.", "---", "Use valid.", ""].join("\n"),
    );

    const { skills, diagnostics } = loadKanaSkills({ includeDefaults: false, skillPaths: [root] });

    expect(diagnostics).toEqual([]);
    expect(skills.map((skill) => skill.name)).toEqual(["valid"]);
  });

  test("rejects configured markdown files that are not SKILL.md", () => {
    const root = createTempDir();
    const skillPath = path.join(root, "review.md");
    writeSkill(
      skillPath,
      [
        "---",
        "name: review",
        "description: Should not load.",
        "---",
        "This is not a skill file.",
        "",
      ].join("\n"),
    );

    const { skills, diagnostics } = loadKanaSkills({
      includeDefaults: false,
      skillPaths: [skillPath],
    });

    expect(skills).toEqual([]);
    expect(diagnostics).toEqual([
      {
        type: "warning",
        code: "read_failed",
        message: "skill path is not a directory or SKILL.md file",
        path: skillPath,
      },
    ]);
  });

  test("keeps the first skill when names collide", () => {
    const root = createTempDir();
    writeSkill(
      path.join(root, "first", "SKILL.md"),
      ["---", "name: same-name", "description: First skill.", "---", "Use first.", ""].join("\n"),
    );
    writeSkill(
      path.join(root, "second", "SKILL.md"),
      ["---", "name: same-name", "description: Second skill.", "---", "Use second.", ""].join("\n"),
    );

    const { skills, diagnostics } = loadKanaSkills({
      includeDefaults: false,
      skillPaths: [root],
    });

    expect(skills.map((skill) => skill.filePath)).toEqual([path.join(root, "first", "SKILL.md")]);
    expect(diagnostics).toContainEqual({
      type: "collision",
      code: "name_collision",
      message: 'skill name "same-name" already loaded',
      path: path.join(root, "second", "SKILL.md"),
      winnerPath: path.join(root, "first", "SKILL.md"),
    });
  });

  test("prefers project skills over global skills with the same name", () => {
    const env = createTempEnv();
    const cwd = createTempDir();
    const { home } = getKanaConfigPaths(env);
    writeSkill(
      path.join(home, "skills", "same-name", "SKILL.md"),
      ["---", "name: same-name", "description: Global skill.", "---", "Use global.", ""].join("\n"),
    );
    writeSkill(
      path.join(cwd, ".kana", "skills", "same-name", "SKILL.md"),
      ["---", "name: same-name", "description: Project skill.", "---", "Use project.", ""].join(
        "\n",
      ),
    );

    const { skills, diagnostics } = loadKanaSkills({ cwd, env });

    expect(skills.map((skill) => skill.filePath)).toEqual([
      path.join(cwd, ".kana", "skills", "same-name", "SKILL.md"),
    ]);
    expect(diagnostics).toContainEqual({
      type: "collision",
      code: "name_collision",
      message: 'skill name "same-name" already loaded',
      path: path.join(home, "skills", "same-name", "SKILL.md"),
      winnerPath: path.join(cwd, ".kana", "skills", "same-name", "SKILL.md"),
    });
  });

  test("formats the supplied skills for the system prompt", () => {
    const env = createTempEnv();
    const { home } = getKanaConfigPaths(env);

    const prompt = formatKanaSkillsForPrompt([
      {
        name: "visible-skill",
        description: 'Handles <xml> & "quotes".',
        filePath: path.join(home, "skills", "visible-skill", "SKILL.md"),
        baseDir: path.join(home, "skills", "visible-skill"),
      },
    ]);

    expect(prompt).toContain("<available_skills>");
    expect(prompt).toContain("<name>visible-skill</name>");
    expect(prompt).toContain("Handles &lt;xml&gt; &amp; &quot;quotes&quot;.");
    expect(prompt).toContain(
      `<location>${path.join(home, "skills", "visible-skill", "SKILL.md")}</location>`,
    );
  });

  test("returns an empty prompt when no skills are supplied", () => {
    expect(formatKanaSkillsForPrompt([])).toBe("");
  });

  test("formats a user-selected Skill invocation", () => {
    expect(
      formatKanaSkillInvocation(
        {
          name: "manual-skill",
          description: "Use this Skill manually.",
          filePath: "/tmp/manual-skill/SKILL.md",
          baseDir: "/tmp/manual-skill",
        },
        "  Handle this request.  ",
      ),
    ).toBe(
      [
        '[User explicitly selected the "manual-skill" Skill for this request.]',
        'Use this Skill to complete the request below. Read and follow "/tmp/manual-skill/SKILL.md" completely, resolving relative paths from "/tmp/manual-skill".',
        "",
        "Handle this request.",
      ].join("\n"),
    );
  });

  test("does not require project skills to be allowlisted", () => {
    const cwd = createTempDir();
    const prompt = formatKanaSkillsForPrompt([
      {
        name: "project-skill",
        description: "Project-local skill.",
        filePath: path.join(cwd, ".kana", "skills", "project-skill", "SKILL.md"),
        baseDir: path.join(cwd, ".kana", "skills", "project-skill"),
      },
    ]);

    expect(prompt).toContain("<name>project-skill</name>");
  });

  test("loads skill activation state for current effective skills", () => {
    const env = createTempEnv();
    const cwd = createTempDir();
    const { home } = getKanaConfigPaths(env);
    writeSkillConfig(home, ["[model_invocation]", 'enabled = ["enabled-global"]', ""].join("\n"));
    writeSkill(
      path.join(cwd, ".kana", "skills", "project-skill", "SKILL.md"),
      ["---", "name: project-skill", "description: Project skill.", "---", "Use project.", ""].join(
        "\n",
      ),
    );
    writeSkill(
      path.join(home, "skills", "enabled-global", "SKILL.md"),
      [
        "---",
        "name: enabled-global",
        "description: Enabled global.",
        "---",
        "Use global.",
        "",
      ].join("\n"),
    );
    writeSkill(
      path.join(home, "skills", "disabled-global", "SKILL.md"),
      [
        "---",
        "name: disabled-global",
        "description: Disabled global.",
        "---",
        "Use global.",
        "",
      ].join("\n"),
    );

    const { skills } = loadKanaSkillActivations({ cwd, env });

    expect(
      skills.map(({ name, scope, enabled, mutable }) => ({
        name,
        scope,
        enabled,
        mutable,
      })),
    ).toEqual([
      {
        name: "project-skill",
        scope: "project",
        enabled: true,
        mutable: false,
      },
      {
        name: "disabled-global",
        scope: "global",
        enabled: false,
        mutable: true,
      },
      {
        name: "enabled-global",
        scope: "global",
        enabled: true,
        mutable: true,
      },
    ]);
  });

  test("saves enabled global skill names", () => {
    const env = createTempEnv();
    const { home } = getKanaConfigPaths(env);

    saveEnabledGlobalSkillNames(["second", "first"], { env });

    expect(readFileSync(path.join(home, "skills", "skills.toml"), "utf8")).toBe(
      ["[model_invocation]", 'enabled = ["second", "first"]', ""].join("\n"),
    );
  });

  test("keeps a startup snapshot and merges writes with the latest activation file", () => {
    const env = createTempEnv();
    const cwd = createTempDir();
    const { home } = getKanaConfigPaths(env);
    for (const name of ["first", "second", "third"]) {
      writeSkill(
        path.join(home, "skills", name, "SKILL.md"),
        ["---", `name: ${name}`, `description: ${name} skill.`, "---", `Use ${name}.`, ""].join(
          "\n",
        ),
      );
    }
    writeSkillConfig(home, ["[model_invocation]", 'enabled = ["first"]', ""].join("\n"));
    const store = createKanaSkillStore({ cwd, env });

    writeSkillConfig(home, ["[model_invocation]", 'enabled = ["first", "second"]', ""].join("\n"));

    expect(enabledSkillNames(store.load())).toEqual(["first"]);

    store.saveEnabledGlobalNames(["third"]);

    expect(readFileSync(path.join(home, "skills", "skills.toml"), "utf8")).toBe(
      ["[model_invocation]", 'enabled = ["second", "third"]', ""].join("\n"),
    );
    expect(enabledSkillNames(store.load())).toEqual(["third"]);
  });

  test("keeps generic skill instructions in system and puts available skills in runtime context", async () => {
    const assembly = buildKanaPromptAssembly({
      cwd: "/repo",
      env: createTempEnv(),
      skills: [
        {
          name: "test-skill",
          description: "Use for tests.",
          filePath: "/repo/.kana/skills/test-skill/SKILL.md",
          baseDir: "/repo/.kana/skills/test-skill",
        },
      ],
    });
    const prompt = await assembly.assemble({ signal: new AbortController().signal });

    expect(prompt.system).toContain("Skills listed in runtime context");
    expect(prompt.system).not.toContain('"currentDate":');
    expect(prompt.system).not.toContain("<available_skills>");
    expect(prompt.context.find((snapshot) => snapshot.source === "skills")).toEqual({
      source: "skills",
      status: "active",
      content: expect.stringContaining("<name>test-skill</name>"),
    });
  });

  test("createKanaAgent lists skills loaded from the default directories", async () => {
    const cwd = createTempDir();
    const home = createTempDir();
    const previousCwd = process.cwd();
    const previousKanaHome = process.env.KANA_HOME;
    const previousKey = process.env.KANA_DEEPSEEK_KEY;
    process.env.KANA_HOME = path.join(home, ".kana");
    process.env.KANA_DEEPSEEK_KEY = "secret";
    writeSkill(
      path.join(cwd, ".kana", "skills", "project-skill", "SKILL.md"),
      [
        "---",
        "name: project-skill",
        "description: Project-local skill.",
        "---",
        "Use project skill.",
        "",
      ].join("\n"),
    );

    try {
      process.chdir(cwd);
      const resolvedCwd = process.cwd();
      const config = {
        ...DEFAULT_KANA_CONFIG,
        provider: {
          ...DEFAULT_KANA_CONFIG.provider,
          deepseek: {
            ...DEFAULT_KANA_CONFIG.provider.deepseek,
            apiKeyEnv: "KANA_DEEPSEEK_KEY",
          },
        },
      };
      const loadedSkills = loadKanaSkillActivations().skills.filter((skill) => skill.enabled);
      const agent = createKanaAgent(
        config.agent,
        { providers: config.provider },
        { skills: loadedSkills },
      );

      expect(agent.state.system).toContain("Skills listed in runtime context");
      expect(agent.state.system).not.toContain("<name>project-skill</name>");
      const assembly = buildKanaPromptAssembly({ cwd: resolvedCwd, skills: loadedSkills });
      const assembled = await assembly.assemble({ signal: new AbortController().signal });
      const skillsContext = assembled.context.find((snapshot) => snapshot.source === "skills");
      expect(skillsContext?.status).toBe("active");
      expect(skillsContext?.content).toContain("<name>project-skill</name>");
      expect(skillsContext?.content).toContain(
        `<location>${path.join(
          resolvedCwd,
          ".kana",
          "skills",
          "project-skill",
          "SKILL.md",
        )}</location>`,
      );
    } finally {
      process.chdir(previousCwd);
      restoreEnv("KANA_HOME", previousKanaHome);
      restoreEnv("KANA_DEEPSEEK_KEY", previousKey);
    }
  });

  test("loads multiline descriptions", () => {
    const root = createTempDir();
    writeSkill(
      path.join(root, "manual-skill", "SKILL.md"),
      [
        "---",
        "name: manual-skill",
        "description: |",
        "  First line.",
        "  Second line.",
        "---",
        "Use manually.",
        "",
      ].join("\n"),
    );

    const { skills } = loadKanaSkills({ includeDefaults: false, skillPaths: [root] });

    expect(skills[0]?.description).toBe("First line.\nSecond line.");
  });
});

function createTempEnv(): NodeJS.ProcessEnv {
  return {
    KANA_HOME: path.join(createTempDir(), ".kana"),
  };
}

function createTempDir(): string {
  const tempDir = mkdtempSync(path.join(tmpdir(), "kana-skills-"));
  tempDirs.push(tempDir);
  return tempDir;
}

function writeSkillConfig(home: string, content: string): void {
  const filePath = path.join(home, "skills", "skills.toml");
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content);
  expect(readFileSync(filePath, "utf8")).toBe(content);
}

function writeSkill(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content);
  expect(readFileSync(filePath, "utf8")).toBe(content);
}

function enabledSkillNames(result: ReturnType<ReturnType<typeof createKanaSkillStore>["load"]>) {
  return result.skills.filter((skill) => skill.enabled).map((skill) => skill.name);
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
    return;
  }

  process.env[name] = value;
}
