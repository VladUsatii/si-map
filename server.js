// Usage: OUT_DIR=out CONTRACTS_DIR=Web3Bugs/contracts node server.js
// If not set, defaults to "out" and "Web3Bugs/contracts" relative to process.cwd().
import fs from "fs";
import fsp from "fs/promises";
import path from "path";
import express from "express";
import crypto from "crypto";
import process from "process";
import cors from "cors";

const app = express();
app.use(cors());
app.use(express.json({ limit: "10mb" }));
const ROOT = process.cwd();
const OUT_DIR = path.resolve(ROOT, process.env.OUT_DIR || "out");
const CONTRACTS_DIR = path.resolve(ROOT, process.env.CONTRACTS_DIR || path.join("Web3Bugs", "contracts"));
const LABELS_PATH = path.resolve(ROOT, "labels.json");

function isNumericDir(name) { return /^\d+$/.test(name); }
function hashId(s) { return crypto.createHash("sha1").update(s, "utf8").digest("hex").slice(0, 12); }

import os from "os";
function normPosix(p) { return p.replace(/\\/g, "/").replace(/^\.\/+/, ""); }
function stripLeadingContracts(p) {
  const s = normPosix(p);
  // Remove one or more leading "contracts/" segments
  return s.replace(/^(?:\.+\/)?(?:contracts\/)+/i, "");
}

async function fileContainsSnippet(absPath, needle, maxBytes = 512*1024) {
    try {
      const fh = await fsp.open(absPath, "r");
      const stat = await fh.stat();
      const len = Math.min(stat.size, maxBytes);
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, 0);
      await fh.close();
      return buf.toString("utf8").includes(needle);
    } catch { return false; }
  }

// Per-repo index cache
// repoId -> { all: string[], byBase: Map<basename, string[]> }
const repoIndexCache = new Map();

async function buildRepoIndex(repoId) {
  const root = path.join(CONTRACTS_DIR, String(repoId));
  const all = [];
  async function walk(dir) {
    const ents = await fsp.readdir(dir, { withFileTypes: true });
    for (const e of ents) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else all.push(p);
    }
  }
  await walk(root);

  const byBase = new Map();
  for (const p of all) {
    const base = path.basename(p);
    if (!byBase.has(base)) byBase.set(base, []);
    byBase.get(base).push(p);
  }
  const idx = { all, byBase };
  repoIndexCache.set(repoId, idx);
  return idx;
}

async function getRepoIndex(repoId) {
  return repoIndexCache.get(repoId) || buildRepoIndex(repoId);
}

// Score paths by length of common suffix vs desired
function suffixScore(fullPath, desiredSuffix) {
  const a = normPosix(fullPath);
  const b = normPosix(desiredSuffix);
  // quick reject
  if (!a.endsWith(b)) {
    // still give partial credit: compare path parts from end
    const ap = a.split("/").reverse();
    const bp = b.split("/").reverse();
    let i = 0;
    while (i < ap.length && i < bp.length && ap[i] === bp[i]) i++;
    return i; // number of matching trailing parts
  }
  // perfect suffix match: bonus
  return b.split("/").length + 1000;
}

async function resolveContractPath(repoId, relFile) {
  const repoRoot = path.join(CONTRACTS_DIR, String(repoId));
  const raw = String(relFile || "").trim();
  if (!raw) throw new Error("Empty relFile");

  // 1) exact join first
  const exact = path.resolve(repoRoot, raw);
  try { await fsp.access(exact); return { chosen: exact, candidates: [exact] }; } catch {}

  // 2) try stripped leading contracts/… variants
  const stripped = stripLeadingContracts(raw);
  const attempt2 = path.resolve(repoRoot, stripped);
  try { await fsp.access(attempt2); return { chosen: attempt2, candidates: [attempt2] }; } catch {}

  // 3) index & suffix/basename search
  const idx = await getRepoIndex(repoId);
  const base = path.basename(raw);
  const pool = new Set(idx.all); // default: everything

  // Prefer files sharing the same basename, if any
  const baseList = idx.byBase.get(base);
  const candidates = (baseList && baseList.length) ? baseList : Array.from(pool);

  // Score by longest common suffix (path parts), with perfect suffix getting big bonus
  const desiredSuffixes = [raw, stripped].map(normPosix);
  let best = null, bestScore = -1;
  const scored = [];
  for (const p of candidates) {
    const s = Math.max(...desiredSuffixes.map(ds => suffixScore(p, ds)));
    scored.push([s, p]);
    if (s > bestScore) { bestScore = s; best = p; }
  }
  // Sort candidates by score desc (keep top few to report)
  scored.sort((x, y) => y[0] - x[0]);
  const top = scored.slice(0, 8).map(([_, p]) => p);

  const hintMatch = /([A-Za-z_]\w*)\.\('([A-Za-z_]\w*)'/.exec(String(raw)) || null;
  if (hintMatch) {
    const [, contractHint, fnHint] = hintMatch;
    const hint = fnHint || contractHint;
    for (let i = 0; i < scored.length; i++) {
      const [score, cand] = scored[i];
      // eslint-disable-next-line no-await-in-loop
      const has = await fileContainsSnippet(cand, hint);
      if (has) scored[i] = [score + 5, cand]; // small bonus
    }
    scored.sort((x, y) => y[0] - x[0]);
    best = scored[0][1];
  }

  if (!best) throw new Error(`No match for ${raw}`);
  return { chosen: best, candidates: scored.slice(0, 8).map(([_, p]) => p) };
}

async function ensureLabels() {
  try { await fsp.access(LABELS_PATH); }
  catch { await fsp.writeFile(LABELS_PATH, JSON.stringify({}), "utf8"); }
}
async function readLabels() {
  await ensureLabels();
  return JSON.parse(await fsp.readFile(LABELS_PATH, "utf8"));
}
async function writeLabels(labels) {
  await fsp.writeFile(LABELS_PATH, JSON.stringify(labels, null, 2), "utf8");
}

function safeJoin(base, rel) {
  const p = path.resolve(base, rel);
  if (!p.startsWith(base)) throw new Error("Path traversal attempt");
  return p;
}

function parseSlither(stdout) {
    const headerRe = /^\[(.+?)\]\s*(.*)$/; // [rule] summary
    const bulletRe = /^\s*•\s*(read|write)\s+(.+?):(\d+)\s+\((.+)\)\s*$/;
  
    // 1) Skip preamble: start AFTER the first blank line that is followed by a header
    const rawLines = stdout.split(/\r?\n/);
    let startIdx = 0;
    for (let i = 0; i < rawLines.length - 1; i++) {
      if (rawLines[i].trim() === "" && headerRe.test(rawLines[i + 1])) { startIdx = i + 1; break; }
    }
    const lines = rawLines.slice(startIdx);
  
    // 2) Parse findings
    const findings = [];
    let current = null;
    for (const raw of lines) {
      const line = raw.trimEnd();
      const h = line.match(headerRe);
      if (h) {
        if (current) findings.push(current);
        current = {
          id: null,
          rule: h[1].trim(),
          summary: h[2].trim(),
          bullets: [],
          rawBlock: raw + "\n",
        };
        continue;
      }
      if (current) {
        current.rawBlock += raw + "\n";
        const b = line.match(bulletRe);
        if (b) {
          const [, kind, filePath, lineNo, sig] = b;
          current.bullets.push({
            kind, // 'read'|'write'
            relPath: filePath.trim(),
            line: parseInt(lineNo, 10),
            signature: sig.trim(),
          });
        }
      }
    }
    if (current) findings.push(current);
  
    // Stable IDs across runs
    for (const f of findings) {
      const key = [f.rule, f.summary, ...f.bullets.map(b => `${b.kind}:${b.relPath}:${b.line}`)].join("|");
      f.id = hashId(key);
    }
    return findings;
}

app.get("/api/repos", async (_req, res) => {
  try {
    const outDirs = await fsp.readdir(OUT_DIR, { withFileTypes: true });
    const repoIds = outDirs.filter(d => d.isDirectory() && isNumericDir(d.name)).map(d => d.name);

    // Mark availability of corresponding contracts
    const annotated = await Promise.all(repoIds.map(async (id) => {
      const contractsRoot = path.join(CONTRACTS_DIR, id);
      const exists = await fsp.access(contractsRoot).then(() => true).catch(() => false);
      return { id, hasCode: exists };
    }));

    res.json({ repoIds: annotated, base: { OUT_DIR, CONTRACTS_DIR } });
  } catch (e) {
    res.status(500).json({ error: String(e) });
  }
});

app.get("/api/ablations/:repoId", async (req, res) => {
  const { repoId } = req.params;
  try {
    const repoOut = safeJoin(OUT_DIR, repoId);
    const abls = (await fsp.readdir(repoOut, { withFileTypes: true }))
      .filter(d => d.isDirectory()).map(d => d.name);

    const details = {};
    for (const abl of abls) {
      const ablDir = path.join(repoOut, abl);
      const runs = (await fsp.readdir(ablDir, { withFileTypes: true }))
        .filter(d => d.isDirectory()).map(d => d.name).filter(n => /^\d+$/.test(n));
      const available = [];
      for (const r of runs) {
        const slPath = path.join(ablDir, r, "slither_stdout.txt");
        const ok = await fsp.access(slPath).then(() => true).catch(() => false);
        if (ok) available.push(parseInt(r, 10));
      }
      details[abl] = available.sort((a, b) => a - b);
    }
    res.json({ ablations: details });
  } catch (e) {
    res.status(500).json({ error: String(e) });
  }
});

app.get("/api/slither/:repoId/:abl/:run", async (req, res) => {
  const { repoId, abl, run } = req.params;
  try {
    const slPath = safeJoin(OUT_DIR, path.join(repoId, abl, String(run), "slither_stdout.txt"));
    const text = await fsp.readFile(slPath, "utf8");
    const findings = parseSlither(text);
    res.json({ text, findings });
  } catch (e) {
    res.status(404).json({ error: String(e) });
  }
});

app.get("/api/code/:repoId", async (req, res) => {
    const { repoId } = req.params;
    const relFile = req.query.file;
    if (typeof relFile !== "string") return res.status(400).json({ error: "Missing ?file=" });
    try {
      const { chosen, candidates } = await resolveContractPath(repoId, relFile);
      const content = await fsp.readFile(chosen, "utf8");
      res.json({
        content,
        path: chosen,
        candidates: candidates.length > 1 ? candidates : undefined
      });
    } catch (e) { res.status(404).json({ error: String(e) }); }
});

app.get("/api/labels", async (_req, res) => {
  try { res.json(await readLabels()); }
  catch (e) { res.status(500).json({ error: String(e) }); }
});

app.post("/api/labels", async (req, res) => {
  try {
    const { repoId, abl, run, findingId, label } = req.body || {};
    if (!repoId || !abl || run == null || !findingId || !["TP","FP","ZD"].includes(label))
      return res.status(400).json({ error: "Invalid payload" });

    const labels = await readLabels();
    const key = `${repoId}:${abl}:${run}:${findingId}`;
    labels[key] = label;
    await writeLabels(labels);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: String(e) });
  }
});

app.use("/", express.static(path.join(ROOT, "public")));
const PORT = process.env.PORT || 5177;
app.listen(PORT, () => {
  console.log(`SI viewer running on http://localhost:${PORT}`);
  console.log(`OUT_DIR=${OUT_DIR}`);
  console.log(`CONTRACTS_DIR=${CONTRACTS_DIR}`);
});