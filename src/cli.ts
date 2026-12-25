/**
 * CLI — every capability exists here first (architecture §4-④).
 * JSON out by default (agent-first consumers), `--pretty` for humans.
 */
import { resolve, join } from 'node:path';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { Store, type NeighborRow, type SymbolRow } from './store/store.js';
import { importScip, indexRepo } from './app/index.js';
import { storeToScipPlus } from './protocol/scip-export.js';
import { encodeScip } from './protocol/scip.js';
import { parseUnifiedDiff } from './core/diff.js';
import { retrieveForDiff, DEFAULT_BUDGET } from './core/retrieval.js';
import { loadGoldenFile, runEval } from './app/eval.js';
import { ingestDocs } from './app/docs.js';
import { configuredEmbedding, embedIndex, evalSearch, semanticSearch, type SearchCase } from './app/embed.js';
import { answer, buildAskContext, evalDocs, evalReasons, type DocsCase, type ReasonCase } from './app/ask.js';
import { markNamed } from './app/citations.js';
import { resolveEmbeddingProvider } from './llm/embedding.js';
import { assembleReviewPack, renderReviewPack } from './core/contextpack.js';
import { generateReview, buildReviewRequest, renderReviewMarkdown } from './app/review.js';
import { resolveProvider } from './llm/registry.js';
import { learn, recordReviewOutcome } from './app/loop.js';
import { defaultLinkMapPath, link, loadLinkMap, unlink } from './app/link.js';
import { clearDispatches, resolveDispatches } from './app/resolve-dispatches.js';
import { buildMap, renderMapMarkdown } from './core/map.js';

interface Flags {
  db?: string;
  /** repo-name filter for cross-repo queries (#11) */
  repo?: string;
  /** repo name recorded at index time (default: basename of the root) */
  repoName?: string;
  /** source-root override for pack/review/eval when the recorded root moved */
  root?: string;
  /** review model override; unset = LLM_MODEL / LIBRARIAN_MODEL / provider default (ADR-10) */
  model?: string;
  hops?: number;
  budget: number;
  pretty: boolean;
  source: boolean;
  dryRun: boolean;
  markdown: boolean;
  useCache?: boolean;
  holdout: boolean;
  note?: string;
  good: boolean;
  bad: boolean;
  limit: number;
  include: string[];
  json: boolean;
  /** export format selector (`librarian export --scip`) */
  scip: boolean;
  /** `librarian import --prefer-scip`: keep degrade docs a native extractor claims */
  preferScip: boolean;
  /** `librarian link --map <file>`: the package → repo declaration (#27) */
  map?: string;
  /** `librarian link --clear`: revert every cross-repo edge to unresolved */
  clear: boolean;
  /** pack/review/retrieve/eval: add the semantic stage (ADR-11, needs `embed`) */
  semantic: boolean;
  /** `librarian search --tests`: include test blocks */
  tests: boolean;
}

function parseArgs(argv: string[]): { command: string; positional: string[]; flags: Flags } {
  const flags: Flags = {
    budget: DEFAULT_BUDGET,
    pretty: false,
    source: false,
    dryRun: false,
    markdown: false,
    holdout: false,
    good: false,
    bad: false,
    limit: 20,
    include: [],
    json: false,
    scip: false,
    preferScip: false,
    clear: false,
    semantic: false,
    tests: false,
  };
  const positional: string[] = [];
  let command = '';
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--db') flags.db = argv[++i];
    else if (a === '--repo') flags.repo = argv[++i];
    else if (a === '--repo-name') flags.repoName = argv[++i];
    else if (a === '--root') flags.root = argv[++i];
    else if (a === '--hops') flags.hops = Number(argv[++i]);
    else if (a === '--budget') flags.budget = Number(argv[++i]);
    else if (a === '--limit') flags.limit = Number(argv[++i]);
    else if (a === '--include') flags.include.push(argv[++i]);
    else if (a === '--json') flags.json = true;
    else if (a === '--map') flags.map = argv[++i];
    else if (a === '--clear') flags.clear = true;
    else if (a === '--scip') flags.scip = true;
    else if (a === '--semantic') flags.semantic = true;
    else if (a === '--tests') flags.tests = true;
    else if (a === '--prefer-scip') flags.preferScip = true;
    else if (a === '--source') flags.source = true;
    else if (a === '--model') flags.model = argv[++i];
    else if (a === '--dry-run') flags.dryRun = true;
    else if (a === '--markdown') flags.markdown = true;
    else if (a === '--use-cache') flags.useCache = true;
    else if (a === '--no-cache') flags.useCache = false;
    else if (a === '--holdout') flags.holdout = true;
    else if (a === '--note') flags.note = argv[++i];
    else if (a === '--good') flags.good = true;
    else if (a === '--bad') flags.bad = true;
    else if (a === '--pretty') flags.pretty = true;
    else if (!command) command = a;
    else positional.push(a);
  }
  return { command, positional, flags };
}

function defaultDb(repoRoot?: string): string {
  const base = repoRoot ?? process.cwd();
  return join(base, '.librarian', 'index.db');
}

function emit(value: unknown, pretty: boolean): void {
  console.log(JSON.stringify(value, null, pretty ? 2 : undefined));
}

function fail(message: string): never {
  console.error(JSON.stringify({ error: { message } }));
  process.exit(1);
}

const HELP = `codex-librarian — graph-first code knowledge store (docs/architecture.md)

Usage:
  librarian index <repo> [--db <file>] [--repo-name <name>] [--include <prefix>]...
                                              Index a repository (incremental) —
                                              several repos may share one db (#11);
                                              --repo-name defaults to the basename,
                                              --include restricts to path prefixes
  librarian stats [--db <file>]               Store statistics (incl. per-repo)
  librarian map [--json] [--db <file>]        Deterministic codebase map (markdown)
  librarian symbols <query> [--limit N]       Find symbols by (partial) name
  librarian file <path>                       Symbols declared in a file
  librarian graph <symbol> [--hops N]         k-hop neighborhood of a symbol
  librarian retrieve <diff-file|-> [--budget N] [--source]
                                              Context pack for a unified diff
  librarian eval <golden.json> [--budget N]   Retrieval match rate vs golden set
  librarian export --scip [<out[.scip]>] [--repo <name>]
                                              Write one repo's index as SCIP+:
                                              <out>.scip (standard SCIP) +
                                              <out>.scip-ext.json (sidecar)
  librarian import <index.scip> [--repo-name <name>] [--root <dir>] [--prefer-scip]
                                              Ingest a SCIP index; reads the
                                              .scip-ext.json sidecar when present,
                                              degrades to base-only edges otherwise.
                                              Degrade docs whose extension a native
                                              extractor claims are skipped (native
                                              wins); --prefer-scip keeps them
  librarian link [--map <file>] [--dry-run] [--clear]
                                              Resolve cross-repo imports (#27)
                                              from a declared package → repo map
                                              (default: <db-dir>/links.json).
                                              Nothing is linked without it;
                                              --clear reverts to unresolved
  librarian resolve-dispatches [--dry-run] [--clear] [--repo <name>]
                                              Bind framework-convention dispatch
                                              edges (#43): CakePHP redirect/
                                              setAction → <Foo>Controller::<action>.
                                              Convention-based, refuses ambiguity;
                                              --clear reverts to unresolved
  librarian docs [--repo <name>] [--include <prefix>]...
                                              Take in Markdown documents so \`ask\`
                                              can cite them (ADR-12). Run before \`embed\`
  librarian embed [--model M] [--repo <name>]
                                              Embed symbols for semantic search
                                              (ADR-11; incremental). Sends source
                                              text to EMBEDDING_BASE_URL, model:
                                              --model / EMBEDDING_MODEL
  librarian search "<question>" [--limit N] [--tests]
                                              Symbols closest to a natural-language
                                              question (needs \`embed\`)
  librarian ask "<question>" [--model M] [--dry-run] [--markdown]
                                              Answer from the code graph. Finds
                                              code by meaning too when the index is
                                              embedded and EMBEDDING_* is set
  librarian eval-search <golden.json>         hit@k / MRR of \`search\`
  librarian eval-docs <golden.json>           Did the answering passage reach the
                                              \`ask\` context: without docs, with
                                              docs, and without code pieces
  librarian eval-reasons <golden.json> [--model M]
                                              Does \`ask\` say so when no reason is
                                              on record? Calls the LLM per case
  librarian pack <diff-file|->                Sectioned Context Pack (markdown)
  librarian review <diff-file|-> [--model M] [--dry-run] [--markdown]
                                              LLM review grounded in the pack.
                                              Provider: LLM_PROVIDER env
                                              (default anthropic; ADR-10),
                                              model: --model / LLM_MODEL
  librarian learn <golden.json> [--holdout]   Sweep strategies per diff signature,
                                              promote winners into PatternCache
  librarian patterns                          Show the PatternCache
  librarian history                           Eval results over time (ADR-4 series)
  librarian log [--limit N]                   Recent retrieval-log entries
  librarian feedback <log-id> --good|--bad    Human 👍/👎 on a retrieval
  librarian help                              This help

pack/review apply cached strategies by default (--no-cache to disable);
eval stays on the default strategy unless --use-cache is passed.

retrieve/eval/pack/review --semantic adds similar code from stored embeddings,
within the leftover budget (no model call; off by default).

Common flags: --db <file> (default: <repo>/.librarian/index.db of the current
directory), --pretty (indented JSON).
Multi-repo (#11): symbols/file/graph search across every indexed repo by
default; --repo <name> narrows to one. Source roots come from the repos
table; --root <dir> overrides them (e.g. the recorded root moved).`;

function openStore(flags: Flags): Store {
  const path = flags.db ?? defaultDb();
  if (!existsSync(path)) fail(`no index at ${path} — run \`librarian index <repo>\` first (or pass --db)`);
  return new Store(path);
}

function compactSymbol(s: SymbolRow) {
  return {
    id: s.id,
    repo: s.repo,
    kind: s.kind,
    name: s.container ? `${s.container}.${s.name}` : s.name,
    file: s.file,
    span: [s.spanStart, s.spanEnd],
    signature: s.signature ?? undefined,
  };
}

/**
 * Source roots for reading symbol text (#11): the repos table by default,
 * a --root override when the recorded root is elsewhere on this machine.
 */
function rootResolver(store: Store, flags: Flags): (repo: string) => string | null {
  if (flags.root) {
    const fixed = resolve(flags.root);
    return () => fixed;
  }
  const roots = new Map(store.listRepos().map((r) => [r.name, r.root]));
  if (roots.size === 0) fail('index has no repos recorded — run `librarian index <repo>` first (or pass --root <dir>)');
  return (repo: string) => roots.get(repo) ?? null;
}

function main(): void {
  const { command, positional, flags } = parseArgs(process.argv.slice(2));

  switch (command) {
    case 'index': {
      const root = resolve(positional[0] ?? '.');
      if (!existsSync(root)) fail(`no such directory: ${root}`);
      const store = new Store(flags.db ?? defaultDb(root));
      const report = indexRepo(store, root, { include: flags.include, repoName: flags.repoName });
      store.close();
      emit(report, flags.pretty);
      break;
    }
    case 'stats': {
      const store = openStore(flags);
      // crossRepoEdges is 0 until `librarian link` runs (#27) — it is the only
      // producer of edges whose endpoints live in different repos.
      emit(
        { ...store.stats(), crossRepoEdges: store.countCrossRepoEdges(), repos: store.listRepos() },
        flags.pretty
      );
      store.close();
      break;
    }
    case 'map': {
      const store = openStore(flags);
      const map = buildMap(store);
      store.close();
      // markdown is the committed grep-able artifact; --json for programmatic use
      if (flags.json) emit(map, flags.pretty);
      else console.log(renderMapMarkdown(map));
      break;
    }
    case 'symbols': {
      if (!positional[0]) fail('usage: librarian symbols <query>');
      const store = openStore(flags);
      emit(store.findSymbols(positional[0], flags.limit, flags.repo).map(compactSymbol), flags.pretty);
      store.close();
      break;
    }
    case 'file': {
      if (!positional[0]) fail('usage: librarian file <path>');
      const store = openStore(flags);
      emit(store.symbolsInFile(positional[0], flags.repo).map(compactSymbol), flags.pretty);
      store.close();
      break;
    }
    case 'graph': {
      if (!positional[0]) fail('usage: librarian graph <symbol> [--hops N]');
      const store = openStore(flags);
      const matches = store.findSymbols(positional[0], 2, flags.repo);
      if (matches.length === 0) {
        store.close();
        fail(`no symbol matching "${positional[0]}"`);
      }
      const seed = matches[0];
      const neighbors = store.neighborhood(seed.id, flags.hops ?? 2, flags.limit * 10);
      const edges = store.edgesOf(seed.id);
      emit(
        {
          seed: compactSymbol(seed),
          ambiguous: matches.length > 1 ? matches.slice(1).map(compactSymbol) : undefined,
          hops: flags.hops,
          neighbors: neighbors.map((n: NeighborRow) => ({
            ...compactSymbol(n),
            depth: n.depth,
            via: `${n.direction === 'out' ? '→' : '←'} ${n.edgeKind}`,
          })),
          unresolvedOut: edges.out.filter((e) => !e.resolved).map((e) => `${e.kind} ${e.toName}`),
        },
        flags.pretty
      );
      store.close();
      break;
    }
    case 'retrieve': {
      if (!positional[0]) fail('usage: librarian retrieve <diff-file|-> [--budget N]');
      const diffText =
        positional[0] === '-' ? readFileSync(0, 'utf8') : readFileSync(positional[0], 'utf8');
      const store = openStore(flags);
      const pack = retrieveForDiff(store, rootResolver(store, flags), parseUnifiedDiff(diffText), {
        hops: flags.hops,
        budget: flags.budget,
        withSource: flags.source,
        semantic: flags.semantic,
        repo: flags.repo,
      });
      emit(pack, flags.pretty);
      store.close();
      break;
    }
    case 'eval': {
      if (!positional[0]) fail('usage: librarian eval <golden.json> [--budget N] [--use-cache]');
      const store = openStore(flags);
      const report = runEval(store, rootResolver(store, flags), loadGoldenFile(positional[0]), {
        hops: flags.hops,
        budget: flags.budget,
        useCache: flags.useCache ?? false,
        semantic: flags.semantic,
      });
      store.recordEval({
        golden: positional[0],
        cases: report.aggregate.cases,
        microRecall: report.aggregate.microRecall,
        macroRecall: report.aggregate.macroRecall,
        perfect: report.aggregate.perfectCases,
        budget: flags.budget,
        hops: flags.hops ?? 0,
        usedCache: flags.useCache ?? false,
        // keep the ADR-4 time series readable: a semantic run is not a baseline run
        note: flags.note ?? (flags.semantic ? 'semantic' : undefined),
      });
      emit(report, flags.pretty);
      store.close();
      break;
    }
    case 'ask': {
      const question = positional[0];
      if (!question) fail('usage: librarian ask "<question>" [--model M] [--dry-run] [--markdown]');
      const store = openStore(flags);
      const run = async (): Promise<void> => {
        const context = await buildAskContext(store, rootResolver(store, flags), question, {
          embedding: configuredEmbedding(store),
          repo: flags.repo,
        });
        if (!context) throw new Error('no symbol matches this question');
        const { seeding, request } = context;
        if (flags.dryRun) {
          emit({ dry_run: true, seeding, cited: context.cited, prompt: request.messages[0].content }, flags.pretty);
          return;
        }
        const text = await answer(context, resolveProvider({ model: flags.model }));
        const cited = markNamed(text, context);
        if (flags.markdown) {
          const refs = (named: boolean) =>
            cited
              .filter((c) => !!c.named === named)
              .map((c) => `- ${c.name} — \`${c.file}:${c.span[0]}-${c.span[1]}\``);
          const list = (title: string, items: string[]) => (items.length > 0 ? `\n\n${title}\n\n${items.join('\n')}` : '');
          console.log(`${text}\n\n---${list('回答に出てくるもの', refs(true))}${list('ほかに参照したもの', refs(false))}`);
        } else {
          emit({ answer: text, seeding, cited }, flags.pretty);
        }
      };
      run()
        .then(() => store.close())
        .catch((err: Error) => {
          store.close();
          fail(`ask failed: ${err.message}`);
        });
      break;
    }
    case 'docs': {
      const store = openStore(flags);
      const roots = rootResolver(store, flags);
      const reports = store
        .listRepos()
        .filter((r) => !flags.repo || r.name === flags.repo)
        .map((r) => ingestDocs(store, r.name, roots(r.name) ?? r.root, { include: flags.include }));
      store.close();
      emit(reports, flags.pretty);
      break;
    }
    case 'embed':
    case 'search':
    case 'eval-docs':
    case 'eval-reasons':
    case 'eval-search': {
      const arg = positional[0];
      if (command === 'search' && !arg) fail('usage: librarian search "<question>" [--limit N] [--tests]');
      if (command.startsWith('eval-') && !arg) fail(`usage: librarian ${command} <golden.json>`);
      const store = openStore(flags);
      const run = async (): Promise<unknown> => {
        const provider = resolveEmbeddingProvider({ model: command === 'eval-reasons' ? undefined : flags.model });
        if (command === 'embed') {
          return embedIndex(store, rootResolver(store, flags), provider, { repo: flags.repo });
        }
        if (command === 'eval-docs') {
          const { cases } = JSON.parse(readFileSync(arg, 'utf8')) as { cases: DocsCase[] };
          return evalDocs(store, rootResolver(store, flags), provider, cases, { repo: flags.repo });
        }
        if (command === 'eval-reasons') {
          const { cases } = JSON.parse(readFileSync(arg, 'utf8')) as { cases: ReasonCase[] };
          const llm = resolveProvider({ model: flags.model });
          return evalReasons(store, rootResolver(store, flags), provider, llm, cases, { repo: flags.repo });
        }
        if (command === 'eval-search') {
          const { cases } = JSON.parse(readFileSync(arg, 'utf8')) as { cases: SearchCase[] };
          return evalSearch(store, provider, cases, { repo: flags.repo });
        }
        const hits = await semanticSearch(store, provider, arg, {
          limit: flags.limit,
          repo: flags.repo,
          tests: flags.tests,
        });
        return hits.map((h) => ({ ...compactSymbol(h), similarity: Math.round(h.similarity * 1000) / 1000 }));
      };
      run()
        .then((result) => {
          store.close();
          emit(result, flags.pretty);
        })
        .catch((err: Error) => {
          store.close();
          fail(`${command} failed: ${err.message}`);
        });
      break;
    }
    case 'export': {
      if (!flags.scip) fail('usage: librarian export --scip [<out[.scip]>] [--repo <name>]');
      const store = openStore(flags);
      const repos = store.listRepos();
      const repo =
        flags.repo ??
        (repos.length === 1
          ? repos[0].name
          : (store.close(),
            fail(
              `index has ${repos.length} repos — pass --repo <name> (${repos.map((r) => r.name).join(', ') || 'none indexed'})`
            )));
      const result = storeToScipPlus(store, repo);
      store.close();
      const out = positional[0] ?? `${repo}.scip`;
      const base = out.endsWith('.scip') ? out.slice(0, -'.scip'.length) : out;
      writeFileSync(`${base}.scip`, encodeScip(result.index));
      writeFileSync(`${base}.scip-ext.json`, JSON.stringify(result.ext) + '\n');
      emit(
        {
          repo,
          scip: `${base}.scip`,
          ext: `${base}.scip-ext.json`,
          files: result.files,
          symbols: result.symbols,
          edges: result.edges,
          skippedFiles: result.skipped,
        },
        flags.pretty
      );
      break;
    }
    case 'import': {
      if (!positional[0])
        fail('usage: librarian import <index.scip> [--repo-name <name>] [--root <dir>] [--prefer-scip]');
      const scipPath = resolve(positional[0]);
      if (!existsSync(scipPath)) fail(`no such file: ${scipPath}`);
      const store = new Store(flags.db ?? defaultDb());
      const report = importScip(store, scipPath, {
        repoName: flags.repoName,
        root: flags.root,
        preferScip: flags.preferScip,
      });
      store.close();
      emit(report, flags.pretty);
      break;
    }
    case 'link': {
      const dbPath = flags.db ?? defaultDb();
      const store = openStore(flags);
      if (flags.clear) {
        const report = unlink(store);
        store.close();
        emit(report, flags.pretty);
        break;
      }
      const mapPath = resolve(flags.map ?? defaultLinkMapPath(dbPath));
      if (!existsSync(mapPath)) {
        store.close();
        fail(
          `no link map at ${mapPath} — declare package → repo there, e.g. ` +
            `{"packages":[{"package":"@acme/core","repo":"acme-core"}]} (or pass --map <file>)`
        );
      }
      try {
        const report = link(store, loadLinkMap(mapPath), { dryRun: flags.dryRun });
        store.close();
        emit({ map: mapPath, ...report }, flags.pretty);
      } catch (err) {
        store.close();
        fail((err as Error).message);
      }
      break;
    }
    case 'resolve-dispatches': {
      const store = openStore(flags);
      if (flags.clear) {
        const report = clearDispatches(store);
        store.close();
        emit(report, flags.pretty);
        break;
      }
      const report = resolveDispatches(store, { dryRun: flags.dryRun, repo: flags.repo });
      store.close();
      emit(report, flags.pretty);
      break;
    }
    case 'learn': {
      if (!positional[0]) fail('usage: librarian learn <golden.json> [--holdout]');
      const store = openStore(flags);
      const report = learn(store, rootResolver(store, flags), loadGoldenFile(positional[0]), {
        budget: flags.budget,
        holdout: flags.holdout,
      });
      emit(report, flags.pretty);
      store.close();
      break;
    }
    case 'patterns': {
      const store = openStore(flags);
      emit(store.listPatterns(), flags.pretty);
      store.close();
      break;
    }
    case 'history': {
      const store = openStore(flags);
      emit(store.evalHistory(), flags.pretty);
      store.close();
      break;
    }
    case 'log': {
      const store = openStore(flags);
      emit(store.listRetrievals(flags.limit), flags.pretty);
      store.close();
      break;
    }
    case 'feedback': {
      if (!positional[0] || flags.good === flags.bad) {
        fail('usage: librarian feedback <log-id> (--good | --bad)');
      }
      const store = openStore(flags);
      const ok = store.updateRetrievalOutcome(Number(positional[0]), {
        feedback: flags.good ? 1 : -1,
      });
      store.close();
      if (!ok) fail(`no retrieval log entry with id ${positional[0]}`);
      emit({ id: Number(positional[0]), feedback: flags.good ? 1 : -1 }, flags.pretty);
      break;
    }
    case 'pack':
    case 'review': {
      if (!positional[0]) fail(`usage: librarian ${command} <diff-file|->`);
      const diffText =
        positional[0] === '-' ? readFileSync(0, 'utf8') : readFileSync(positional[0], 'utf8');
      const store = openStore(flags);
      const t0 = Date.now();
      const retrieved = retrieveForDiff(store, rootResolver(store, flags), parseUnifiedDiff(diffText), {
        hops: flags.hops,
        budget: flags.budget,
        withSource: true,
        useCache: flags.useCache ?? true, // learned strategies apply by default here
        semantic: flags.semantic,
        repo: flags.repo,
      });
      const logId = store.logRetrieval({
        source: command,
        signature: retrieved.signature,
        strategy: JSON.stringify(retrieved.strategy),
        fromCache: retrieved.strategyFromCache,
        seeds: retrieved.seeds.map((s) => s.name),
        itemCount: retrieved.items.length,
        elidedCount: retrieved.elided.length,
        usedChars: retrieved.usedChars,
        latencyMs: Date.now() - t0,
      });
      const pack = assembleReviewPack(diffText, retrieved);

      if (command === 'pack') {
        store.close();
        console.log(renderReviewPack(pack));
        break;
      }
      if (flags.dryRun) {
        store.close();
        let provider;
        try {
          provider = resolveProvider({ model: flags.model });
        } catch (err) {
          fail((err as Error).message);
        }
        const request = buildReviewRequest(pack);
        emit(
          {
            dry_run: true,
            provider: provider.name,
            model: provider.model,
            retrieval_log_id: logId,
            strategy_from_cache: retrieved.strategyFromCache,
            system_chars: request.system.length,
            prompt_chars: request.messages[0].content.length,
            prompt: request.messages[0].content,
          },
          flags.pretty
        );
        break;
      }
      generateReview(pack, { model: flags.model })
        .then((result) => {
          // feedback signal (a): write which sections the findings cited
          recordReviewOutcome(store, logId, result);
          store.close();
          if (flags.markdown) console.log(renderReviewMarkdown(result));
          else emit({ retrieval_log_id: logId, ...result }, flags.pretty);
        })
        .catch((err: Error) => {
          store.close();
          fail(`review failed: ${err.message}`);
        });
      break;
    }
    case 'help':
    case '':
    case '--help':
      console.log(HELP);
      break;
    default:
      fail(`unknown command: ${command} (try \`librarian help\`)`);
  }
}

main();
