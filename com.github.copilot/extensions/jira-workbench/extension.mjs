import { joinSession, createCanvas, CanvasError } from "@github/copilot-sdk/extension";
import { homedir } from "node:os";
import { join } from "node:path";
import manifest from "./extension.json" with { type: "json" };
import { Connection } from "./lib/connection.mjs";
import { Store } from "./lib/store.mjs";
import { Cache } from "./lib/cache.mjs";
import { Workbench, withTree } from "./lib/workbench.mjs";
import { startServer } from "./lib/server.mjs";
import { PrReader } from "./lib/github.mjs";
import { HostActions } from "./lib/host-actions.mjs";
import { Updater } from "./lib/updater.mjs";
import { version } from "./lib/version.mjs";

const panels = new Map();
const stateDir = join(process.env.COPILOT_HOME || join(homedir(), ".copilot"), "extensions", "jira-workbench", "artifacts", ".local");
const store = new Store(stateDir), cache = new Cache(stateDir);
// One per process: panels share recent PR reads and the cap on concurrent gh calls.
const prs = new PrReader();
let resolveReady;
const ready = new Promise(resolve => { resolveReady = resolve; });
const [canvasManifest] = manifest.canvases;
const action = (definition, run) => ({
    ...definition,
    handler: async ctx => {
        const entry = panels.get(ctx.instanceId);
        // A panel still opening answers once it is open.
        if (!entry || !await entry.opening.then(() => true, () => false)) throw new CanvasError("workbench_not_open", "Reopen Jira Workbench first.");
        // Agents may read `tree` from any snapshot an action returns; the panel's HTTP snapshot no longer carries it.
        try { return withTree(await run(entry.workbench, ctx.input)); }
        catch (error) { throw new CanvasError("workbench_action_failed", error.message); }
    },
});
const actionHandlers = {
    get_state: w => w.snapshot(),
    refresh_catalog: w => w.catalog({ fresh: true }),
    select_project: (w, input) => w.select(input),
    apply_scope: (w, input) => w.applyScope(input),
    load_more: w => w.loadMore(),
    configure_repository: (w, input) => w.map(input),
    refresh: w => w.refresh({ fresh: true }),
    refresh_execution: (w, input) => w.refreshExecution(input),
    refresh_trace: (w, input) => w.refreshTrace(input.nodeId),
    link_session: (w, input) => w.linkSession(input),
    claim_request: (w, input) => w.claimRequest(input),
    record_session: (w, input) => w.recordSession(input),
    fail_request: (w, input) => w.failRequest(input),
    record_navigation: (w, input) => w.hostActions.acknowledge(input),
    inspect_connections: async w => (await w.gateway.metadata()).filter(t => /Jira|Atlassian|list_repositories|list_projects|get_session|list_sessions|navigate_to/.test(t.name)).map(t => ({ name: t.name, mcpToolName: t.mcpToolName })),
};

let connection, updaterReady = null;
// One updater per extension process, shared by its panels and checking only while one is open. Memoized as a
// promise, so panels opened together on a fresh process cannot each create one.
const sharedUpdater = () => updaterReady ??= version().then(build => new Updater({ ...build, session }))
    .catch(error => { updaterReady = null; throw error; });

// Everything a panel holds is released if the open fails or the panel closes before it finishes.
async function openPanel(ctx, entry) {
    await ready;
    const workbench = new Workbench({
        gateway: connection.gateway, store, cache, github: prs.read,
        hostActions: new HostActions({ session, instanceId: ctx.instanceId }),
        send: options => session.send(options), instanceId: ctx.instanceId,
    });
    let server = null;
    try {
        const requested = ctx.input?.cloudId && ctx.input?.jiraProjectId ? { cloudId: ctx.input.cloudId, jiraProjectId: ctx.input.jiraProjectId } : null;
        // Paint from the shared disk snapshot now; live sources revalidate behind the open panel.
        await workbench.hydrate(requested).catch(() => false);
        const updater = await sharedUpdater();
        server = await startServer(workbench, { updater });
        if (entry.closed) throw new CanvasError("workbench_closed", "The panel was closed while it was opening.");
        Object.assign(entry, { workbench, server, updater });
        updater.acquire();
        connection.attach(workbench);
        void workbench.background(() => workbench.warm(requested));
    } catch (error) {
        workbench.close();
        await server?.close().catch(() => {});
        throw error;
    }
}

const session = await joinSession({
    canvases: [createCanvas({
        ...canvasManifest,
        actions: canvasManifest.actions.map(definition => {
            if (!Object.hasOwn(actionHandlers, definition.name)) {
                throw new Error(`Missing handler for declared canvas action "${definition.name}".`);
            }
            return action(definition, actionHandlers[definition.name]);
        }),
        open: async ctx => {
            let entry = panels.get(ctx.instanceId);
            // Registered before the first await, so a second open of this panel, or its close, finds it.
            if (!entry) {
                entry = { closed: false };
                entry.opening = openPanel(ctx, entry);
                panels.set(ctx.instanceId, entry);
                entry.opening.catch(() => { if (panels.get(ctx.instanceId) === entry) panels.delete(ctx.instanceId); });
            }
            await entry.opening;
            return { title: "Jira Workbench", url: entry.server.url, status: "Read-only Jira · hierarchy and traceability" };
        },
        onClose: async ctx => {
            const entry = panels.get(ctx.instanceId);
            if (!entry) return;
            panels.delete(ctx.instanceId);
            entry.closed = true;
            // A panel still opening tears itself down once it sees the close.
            try { await entry.opening; } catch { return; }
            connection.detach(entry.workbench);
            entry.updater.release();
            const flushed = entry.workbench.close();
            await entry.server.close();
            await flushed;
        },
    })],
});
// The one supervisor of the Atlassian connection, shared by every panel: the first open often races MCP startup.
connection = new Connection(session).start();
resolveReady();
