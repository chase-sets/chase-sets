import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import ts from "@chase-sets/typescript-compiler-api";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { SUBCOMMANDS } from "../ops.mjs";

const roots = [".github/workflows", ".github/actions", "scripts"];
const read = (path) => readFileSync(path, "utf8").replaceAll("\r\n", "\n");
const isIssuesUrl = (text) => /(?:^|[/ ])issues\/?(?:\?.*)?$/.test(text);

function filesUnder(root) {
  return readdirSync(root, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => /\.(?:[cm]?[jt]sx?|ya?ml|ps1|sh|py)$/.test(path) && !/\.(?:test|spec)\./.test(path));
}

// Each finder returns one { typed, code } per place that creates an issue. A place it cannot read counts as untyped.
const creator = (typed, code) => ({ typed, code: code.replace(/\s+/g, " ").slice(0, 160) });

// A GraphQL mutation counts as typed only when the type stands in the mutation text itself.
const graphqlCreators = (text) =>
  [...text.matchAll(/\bcreateIssue\s*\(\s*input\b[^)]*/g)].map(([mutation]) =>
    creator(/\bissueTypeId\b/.test(mutation), mutation),
  );

function cliCreators(rawWords) {
  if (rawWords.some((word, index) => word === "issue" && rawWords[index + 1] === "create"))
    return [creator(false, rawWords.join(" "))];
  if (!rawWords.includes("api")) return [];
  const words = rawWords.flatMap((word) => {
    const [, option, value] = /^(--(?:method|input|field|raw-field)(?==)|-[XfF](?=.))=?([\s\S]*)$/.exec(word) ?? [];
    return option ? [option, value] : [word];
  });
  if (!words.some(isIssuesUrl)) return [];
  const method = words[words.findIndex((word) => /^(?:-X|--method)$/.test(word)) + 1];
  const writes = /^POST$/i.test(method) || words.some((word) => /^(?:-[fF]|--(?:raw-)?field|--input)$/.test(word));
  if (!writes || words.some((word) => /^GET$/i.test(word))) return [];
  // A type that is empty, or comes from a variable without a default, may be missing at run time.
  return [
    creator(
      words.some((word) => /^type=(?:[^\s$*]|\$\{\w+:-[^}$])/.test(word)),
      words.join(" "),
    ),
  ];
}

function shellCreators(source) {
  const text = source.replace(/[\\`]\n\s*/g, " ");
  const values = new Map(
    [...text.matchAll(/^\s*\$?(\w+)\s*=\s*["']?([^"'\n]*)/gm)].map(([, name, value]) => [name, value]),
  );
  const lines = text.split("\n").filter((line) => !/^\s*#/.test(line));
  const creators = graphqlCreators(lines.join("\n"));
  for (const line of lines) {
    const expanded = line.replace(/\$\{?(\w+)\}?/g, (whole, name) => values.get(name) ?? whole);
    for (const command of expanded.split(/(?=\bgh\s)/)) {
      const words = (command.match(/(?:"[^"]*"|'[^']*'|[^\s"'();|&])+/g) ?? []).map((word) =>
        word.replace(/["']/g, ""),
      );
      if (words[0] === "gh") creators.push(...cliCreators(words));
    }
    if (/\b(?:curl|wget|Invoke-RestMethod|Invoke-WebRequest|requests\.post)\b/.test(expanded)) {
      const posts = /(?:\b|-X)POST\b|requests\.post|\s(?:-d|--data\S*|--json|--post-data)\b/i.test(expanded);
      if (posts && /\/issues["'\s,)]|\/issues$/.test(expanded)) {
        creators.push(
          creator(/["'\\]type["'\\]+\s*[:=]\s*["'\\]*(?!null\b|None\b)[^\s"'\\,}$]/.test(expanded), expanded),
        );
      }
    }
  }
  for (const [, , body] of source.matchAll(/\bnode\b[^\n]*<<-?\s*["']?(\w+)["']?[^\n]*\n([\s\S]*?)\n\s*\1\s*$/gm)) {
    creators.push(...javascriptCreators(body));
  }
  for (const [, body] of source.matchAll(/\bnode\b[^\n']*\s(?:-e|--eval)\s+'([^']*)'/g)) {
    creators.push(...javascriptCreators(body));
  }
  return creators;
}

function javascriptCreators(source) {
  const tree = ts.createSourceFile("source.ts", source, ts.ScriptTarget.Latest, true);
  const declarations = new Map();
  const visitAll = (node, visit) => {
    visit(node);
    ts.forEachChild(node, (child) => visitAll(child, visit));
  };
  const isScope = (node) =>
    ts.isSourceFile(node) || ts.isBlock(node) || ts.isFunctionLike(node) || ts.isForOfStatement(node);
  visitAll(tree, (node) => {
    if (!(ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node))) return;
    if (!ts.isIdentifier(node.name)) return;
    const scope = ts.findAncestor(node, isScope);
    if (!declarations.has(scope)) declarations.set(scope, new Map());
    declarations.get(scope).set(node.name.text, ts.isVariableDeclaration(node) ? node.initializer : undefined);
  });
  const initializerOf = (identifier) => {
    const scope = ts.findAncestor(identifier, (node) => declarations.get(node)?.has(identifier.text));
    return scope && declarations.get(scope).get(identifier.text);
  };

  // Every value an expression can take in this file, with "*" for a part only known at run time.
  const branches = (node, depth = 0) => {
    if (!node || depth > 5) return [];
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSpreadElement(node)) {
      return branches(node.expression, depth);
    }
    if (ts.isConditionalExpression(node))
      return [node.whenTrue, node.whenFalse].flatMap((part) => branches(part, depth));
    if (ts.isBinaryExpression(node) && /^(?:\?\?|\|\||&&)$/.test(node.operatorToken.getText(tree))) {
      return [node.left, node.right].flatMap((part) => branches(part, depth));
    }
    const initializer = ts.isIdentifier(node) && initializerOf(node);
    if (initializer) return branches(initializer, depth + 1);
    return [node];
  };
  const texts = (node, depth = 0) => {
    if (depth > 4) return ["*"];
    const next = (part) => texts(part, depth + 1);
    const values = branches(node).flatMap((part) => {
      if (ts.isStringLiteralLike(part)) return [part.text];
      if (ts.isTemplateExpression(part)) {
        return part.templateSpans.reduce(
          (heads, span) => {
            const inserted = next(span.expression);
            return heads.flatMap((head) => inserted.map((text) => head + text + span.literal.text));
          },
          [part.head.text],
        );
      }
      if (ts.isBinaryExpression(part) && part.operatorToken.kind === ts.SyntaxKind.PlusToken) {
        const right = next(part.right);
        return next(part.left).flatMap((left) => right.map((text) => left + text));
      }
      if (ts.isNewExpression(part) && part.expression.getText(tree) === "URL") return next(part.arguments[0]);
      return ["*"];
    });
    return [...new Set(values)];
  };
  const property = (node, name) =>
    branches(node)
      .filter(ts.isObjectLiteralExpression)
      .flatMap((object) => object.properties)
      .find((entry) => entry.name && entry.name.getText(tree).replace(/["']/g, "") === name);
  const value = (entry) => entry?.initializer ?? entry?.name;
  const isEmpty = (node) => /^(?:undefined|null|""|''|``)$/.test(node.getText(tree));
  const setsType = (node) =>
    branches(node).some((part) => {
      if (ts.isCallExpression(part) && part.expression.getText(tree) === "JSON.stringify")
        return setsType(part.arguments[0]);
      if (!ts.isObjectLiteralExpression(part)) return false;
      const type = property(part, "type");
      return (
        (type && !branches(value(type)).some(isEmpty)) ||
        part.properties.some((entry) => ts.isSpreadAssignment(entry) && setsType(entry.expression))
      );
    });

  const creators = [];
  visitAll(tree, (node) => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
      const text = texts(node).join("\n");
      if (/\bcreateIssue\s*\(/.test(text)) {
        const query = ts.findAncestor(node, ts.isStatement) ?? node;
        creators.push(creator(query.getText(tree).includes("issueTypeId"), query.getText(tree)));
      }
      if (/\bgh\s+(?:issue|api)\s/.test(text)) creators.push(...shellCreators(text));
    }
    if (ts.isArrayLiteralExpression(node)) creators.push(...cliCreators(node.elements.flatMap(texts)));
    if (!ts.isCallExpression(node) && !(ts.isNewExpression(node) && node.arguments)) return;
    const callee = node.expression.getText(tree);
    if (/\bissues\s*\??\.\s*create$/.test(callee)) {
      creators.push(creator(setsType(node.arguments[0]), node.getText(tree)));
      return;
    }
    const words = node.arguments.map((argument) => texts(argument));
    creators.push(...cliCreators(words.flat()));
    const request = node.arguments.find((argument) => texts(value(property(argument, "url"))).some(isIssuesUrl));
    if (!request && !words.some((options) => options.some(isIssuesUrl))) return;
    if (words.flat().some((text) => /^POST .*issues$/.test(text))) {
      creators.push(creator(node.arguments.some(setsType), node.getText(tree)));
      return;
    }
    const options = node.arguments.find((argument) => property(argument, "method"));
    if (options) {
      const methods = texts(value(property(options, "method")));
      if (!methods.some((method) => /^(?:POST|\*)$/i.test(method))) return;
      const bodies = ["body", "data"].map((name) => value(property(options, name)));
      creators.push(creator([request, ...bodies].some(setsType), node.getText(tree)));
    } else if (/(?:post|create)\w*$/i.test(callee)) {
      creators.push(creator(node.arguments.some(setsType), node.getText(tree)));
    }
  });
  return creators;
}

function creatorsIn(path, source) {
  if (/\.(?:sh|ps1|py)$/.test(path)) return shellCreators(source);
  if (!/\.ya?ml$/.test(path)) return javascriptCreators(source);
  const creators = [];
  const visit = (value) => {
    if (!value || typeof value !== "object") return;
    for (const [key, child] of Object.entries(value)) {
      if (typeof child !== "string") visit(child);
      else if (key === "run") creators.push(...shellCreators(child));
      else if (key === "script") creators.push(...javascriptCreators(child));
      else creators.push(...graphqlCreators(child));
    }
  };
  visit(parse(source));
  return creators;
}

function scan(root = ".") {
  return roots
    .flatMap((path) => filesUnder(join(root, path)))
    .flatMap((path) => {
      const name = relative(root, path).replaceAll("\\", "/");
      return creatorsIn(name, read(path)).map((found) => ({ path: name, ...found }));
    });
}

const aliasesOf = (path) =>
  Object.entries(SUBCOMMANDS)
    .filter(([, { script }]) => path === `scripts/${script}`)
    .map(([alias]) => alias);

// The steps, in workflows and local composite actions, that run one of the given creators.
function creatorSteps(creatorPaths, stepsByFile) {
  const names = creatorPaths
    .filter((path) => path.startsWith("scripts/"))
    .flatMap((path) => [basename(path), ...aliasesOf(path)]);
  const actions = new Set(
    creatorPaths.filter((path) => path.startsWith(".github/actions/")).map((path) => dirname(path)),
  );
  const runsCreator = ({ step }) =>
    names.some((name) => (step.run ?? "").includes(name)) ||
    actions.has((step.uses ?? "").replace(/^\.\//, "").replace(/\/$/, "")) ||
    shellCreators(step.run ?? "").length > 0 ||
    javascriptCreators(step.with?.script ?? "").length > 0;
  for (let size = -1; size !== actions.size; ) {
    size = actions.size;
    for (const entry of stepsByFile) {
      if (entry.path.startsWith(".github/actions/") && runsCreator(entry)) actions.add(dirname(entry.path));
    }
  }
  return stepsByFile.filter(runsCreator);
}

function stepsOf(path, source) {
  const document = parse(source);
  const jobs = document.jobs ? Object.values(document.jobs) : [{ steps: document.runs?.steps }];
  return jobs.flatMap((job) => (job.steps ?? []).map((step) => ({ path, job, step })));
}

const hidesFailure = ({ job, step }) =>
  job["continue-on-error"] !== undefined ||
  step["continue-on-error"] !== undefined ||
  /\|\|\s*(?:\{(?:[^}]*[;\n])?\s*)?(?:true|:|exit\s+0)|set\s+\+e|\n\s*exit\s+0\s*$/.test(step.run ?? "");

describe("issue creation type contract", () => {
  it("sets a type wherever a workflow, action or script creates an issue", () => {
    const creators = scan();
    expect([...new Set(creators.map(({ path }) => path))]).toEqual(
      expect.arrayContaining([
        ".github/actions/report-scheduled-workflow-alert/action.yml",
        "scripts/file-incident.sh",
        "scripts/release-health-db-duration-drift.mjs",
      ]),
    );
    expect(creators.filter(({ typed }) => !typed)).toEqual([]);
  });

  const typed = { shell: " -f type=Bug", javascript: ' type: "Bug",' };
  it.each([
    ["shell", "gh api --method POST repos/o/r/issues -f title=x@@"],
    ["shell", 'gh api "repos/${GITHUB_REPOSITORY}/issues" \\\n  -f title=x@@'],
    ["shell", 'url="repos/o/r/issues"\ngh api -X POST "$url" -f title=x@@'],
    ["shell", "gh api --method=POST repos/o/r/issues --raw-field=title=x@@"],
    ["shell", "gh api -XPOST repos/o/r/issues@@"],
    ["shell", "gh api repos/o/r/issues --input=issue.json@@"],
    ["javascript", 'await github.rest.issues.create({@@ title: "x" });'],
    ["javascript", 'await octokit.request("POST /repos/{owner}/{repo}/issues", {@@ title: "x" });'],
    [
      "javascript",
      'await fetch(`${api}/repos/${repo}/issues`, { method: "POST", body: JSON.stringify({@@ title }) });',
    ],
    [
      "javascript",
      'const url = new URL("/issues", api); await fetch(url, { method: "POST", body: { ...{@@ title } } });',
    ],
    ["javascript", 'const options = { method: "POST", body: {@@ title } }; await client.json("/issues", options);'],
    [
      "javascript",
      'const path = issue ? `issues/${issue.number}` : "issues"; await request(path, { method: issue ? "PATCH" : "POST", body: {@@ title } });',
    ],
    ["javascript", 'await githubPost("/issues", {@@ title });'],
    ["javascript", 'await request({ method: "POST", url: "/repos/o/r/issues",@@ title });'],
    ["javascript", 'await axios({ method: "post", url: `${api}/issues`, data: {@@ title } });'],
    [
      "javascript",
      'await fetch(new Request("https://api.github.com/repos/o/r/issues", { method: "POST", body: JSON.stringify({@@ title }) }));',
    ],
  ])("reports a planted %s creator only without its type: %s", (language, template) => {
    const root = mkdtempSync(join(tmpdir(), "issue-creation-type-"));
    const wrap = {
      shell: { yaml: (source) => ({ run: source }), extension: "sh" },
      javascript: { yaml: (source) => ({ with: { script: source } }), extension: "mjs" },
    }[language];
    const plant = (source) => {
      const step = wrap.yaml(source);
      for (const [path, text] of [
        [".github/workflows/planted.yml", JSON.stringify({ jobs: { planted: { steps: [step] } } })],
        [".github/actions/planted/action.yml", JSON.stringify({ runs: { using: "composite", steps: [step] } })],
        [`scripts/planted.${wrap.extension}`, source],
      ]) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), text);
      }
      return scan(root);
    };
    try {
      expect(plant(template.replace("@@", "")).map((creator) => creator.typed)).toEqual([false, false, false]);
      expect(plant(template.replace("@@", typed[language])).map((creator) => creator.typed)).toEqual([
        true,
        true,
        true,
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    ["planted.sh", "gh issue create --title x"],
    ["planted.ps1", "gh issue create `\n  --title x"],
    ["planted.sh", 'curl -X POST https://api.github.com/repos/o/r/issues -d \'{"title":"x"}\''],
    ["planted.sh", 'node <<\'NODE\'\nawait client.json("/issues", { method: "POST", body: { title } });\nNODE'],
    ["planted.py", 'requests.post("https://api.github.com/repos/o/r/issues", json={"title": "x"})'],
    ["planted.mjs", 'execFileSync("gh", ["issue", "create", "--title", "x"]);'],
    ["planted.mjs", 'gh(["api", "--method", "POST", "repos/o/r/issues", "-f", "title=x"]);'],
    ["planted.mjs", "execSync(`gh issue create --title ${title}`);"],
    [
      "planted.mjs",
      'await graphql("mutation($input: CreateIssueInput!) { createIssue(input: $input) { issue { id } } }");',
    ],
    ["planted.mjs", 'await fetch("/issues", { method: "POST", body: payloadFor(record) });'],
    ["planted.sh", "gh api graphql -f query='mutation {\n  createIssue(input: { title: \"x\" }) { issue { id } }\n}'"],
    [
      "planted.sh",
      'curl https://api.github.com/graphql -d \'{"query":"mutation{createIssue(input:{title:1}){issue{id}}}"}\'',
    ],
    [
      "planted.py",
      'query = """\nmutation($input: CreateIssueInput!) { createIssue(input: $input) { issue { id } } }\n"""',
    ],
    ["planted.ps1", "$query = 'mutation { createIssue(input: { title: \"x\" }) { issue { id } } }'"],
    ["planted.yml", '{ "with": { "query": "mutation { createIssue(input: { title: 1 }) { issue { id } } }" } }'],
    ["planted.sh", 'curl -XPOST https://api.github.com/repos/o/r/issues --data \'{"type":""}\''],
    ["planted.sh", 'gh api repos/o/r/issues -f title=x -f "type=$ISSUE_TYPE"'],
    ["planted.sh", 'ISSUE_TYPE=""\ngh api repos/o/r/issues -f title=x -f type="$ISSUE_TYPE"'],
    ["planted.mjs", "await github.rest.issues.create({ title, type: undefined });"],
    ["planted.mjs", 'await github.rest.issues.create({ title, type: "" });'],
    ["planted.mjs", 'await github.rest.issues.create({ title, type: urgent ? "Bug" : undefined });'],
  ])("reports %s: %s", (path, source) => {
    expect(creatorsIn(path, source)).toContainEqual(expect.objectContaining({ typed: false }));
  });

  it.each([
    ["planted.sh", 'ISSUE_TYPE=Bug\ngh api repos/o/r/issues -f title=x -f "type=$ISSUE_TYPE"'],
    ["planted.sh", 'gh api repos/o/r/issues -f title=x -f type="${ISSUE_TYPE:-Bug}"'],
    ["planted.sh", 'curl -XPOST https://api.github.com/repos/o/r/issues --data \'{"type":"Bug"}\''],
    ["planted.py", 'query = "mutation { createIssue(input: { issueTypeId: 1 }) { issue { id } } }"'],
  ])("accepts a type that is always set: %s: %s", (path, source) => {
    expect(creatorsIn(path, source)).toEqual([expect.objectContaining({ typed: true })]);
  });

  it.each([
    ["planted.sh", "gh api repos/o/r/issues --jq '.[].number'"],
    ["planted.sh", 'gh api --method POST "repos/o/r/issues/1/comments" -f body=x'],
    ["planted.mjs", 'await client.json("/issues?state=open");'],
    ["planted.mjs", 'await client.json(`/issues/${number}/comments`, { method: "POST", body: { body } });'],
    ["planted.mjs", 'await client.json(`/issues/${number}`, { method: "PATCH", body: { title } });'],
  ])("ignores a read, a comment and an update: %s: %s", (path, source) => {
    expect(creatorsIn(path, source)).toEqual([]);
  });

  it("lets no step that runs a creator hide its failure", () => {
    const creatorPaths = [...new Set(scan().map(({ path }) => path))];
    const steps = [".github/workflows", ".github/actions"]
      .flatMap(filesUnder)
      .filter((path) => /\.ya?ml$/.test(path))
      .flatMap((path) => stepsOf(path.replaceAll("\\", "/"), read(path)));
    const callers = creatorSteps(creatorPaths, steps);
    for (const path of creatorPaths) expect(creatorSteps([path], steps), `${path} has a caller`).not.toEqual([]);
    expect(callers.filter(hidesFailure).map(({ path, step }) => `${path}: ${step.name}`)).toEqual([]);
  });

  it("finds a hidden failure through a script, an ops alias and nested composite actions", () => {
    const monitor = "scripts/release-lock-monitor.mjs";
    const health = "scripts/release-health-delivery-health.mjs";
    const creatorPaths = [monitor, health, ".github/actions/planted-reporter/action.yml"];
    const action = (name, step) => ({ path: `.github/actions/${name}/action.yml`, job: {}, step });
    const callers = [
      { run: `node ${monitor} || true` },
      { run: `set +e\nnode ./${monitor}` },
      { run: `node ${monitor}\nexit 0\n` },
      { run: `pnpm run ops -- ${aliasesOf(health)[0]} || exit 0` },
      { run: `node ${monitor} || { echo failed; exit 0; }` },
      { uses: "./.github/actions/planted-reporter", "continue-on-error": true },
      { uses: "./.github/actions/planted-outer", "continue-on-error": true },
      { run: "gh api --method POST repos/o/r/issues -f type=Bug || :" },
    ];
    const steps = [
      action("planted-outer", { uses: "./.github/actions/planted-inner" }),
      action("planted-inner", { uses: "./.github/actions/planted-reporter" }),
      ...callers.map((step) => ({ path: ".github/workflows/planted.yml", job: {}, step })),
      {
        path: ".github/workflows/planted.yml",
        job: { "continue-on-error": true },
        step: { run: "node scripts/other.mjs" },
      },
    ];
    expect(
      creatorSteps(creatorPaths, steps)
        .filter(hidesFailure)
        .map(({ step }) => step),
    ).toEqual(callers);
  });

  it("documents a typed command for creating an issue by hand", () => {
    const source = read("docs/contributing/backlog-model.md");
    expect(source).toMatch(/gh api --method POST repos\/chase-sets\/chase-sets\/issues -f type=/);
    expect(source).not.toMatch(/\bgh issue create\s+--/);
  });
});
