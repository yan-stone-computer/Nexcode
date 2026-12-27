import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { TOOLS } from "../packages/core/tools.ts";
import { parseSkillMd } from "../packages/core/skills.ts";

const output = resolve("rust/app/data/tools.json");
writeFileSync(output, `${JSON.stringify(TOOLS, null, 2)}\n`, "utf8");
console.log(`Wrote ${TOOLS.length} tools to ${output}`);

const skillsRoot = resolve("packages/catalog/skills");
const skills = readdirSync(skillsRoot)
  .filter(name => name.endsWith(".md"))
  .sort()
  .map(file => {
    const { meta, body } = parseSkillMd(readFileSync(resolve(skillsRoot, file), "utf8"));
    const stem = file.replace(/\.md$/, "");
    const resourceRoot = resolve("packages/catalog/skill-packages", stem);
    return {
      id: `builtin.${stem}`,
      name: meta.name,
      description: meta.description,
      category: meta.category || "未分类",
      version: meta.version || "1.0.0",
      permissions: meta.permissions,
      tools: meta.tools,
      whenToUse: meta.whenToUse,
      author: meta.author,
      body,
      ...(existsSync(resourceRoot) ? { resourceRoot, resourceCount: 1 } : {}),
    };
  });
const skillsOutput = resolve("rust/app/data/skills.json");
writeFileSync(skillsOutput, `${JSON.stringify(skills, null, 2)}\n`, "utf8");
console.log(`Wrote ${skills.length} skills to ${skillsOutput}`);
