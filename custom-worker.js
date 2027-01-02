// Custom worker для cloud-snap: оборачивает сгенерированный OpenNext-воркер и добавляет
// scheduled-обработчик (Cloudflare Cron Trigger). Каждый день в 11:15 МСК (08:15 UTC)
// он запускает workflow "Cleanup telegram uploads" в pic-s через workflow_dispatch API.
// @ts-nocheck
import handler from "./.open-next/worker.js";

const CLEANUP_WORKFLOW = "cleanup-telegram.yml";

async function dispatchCleanup(env) {
    const token = env.GITHUB_TOKEN;
    const owner = env.GITHUB_OWNER || "artycohan";
    const repo = env.GITHUB_REPO || "pic-s";
    const branch = env.GITHUB_BRANCH || "main";
    if (!token) {
        console.log("tg-cleanup cron: GITHUB_TOKEN is missing");
        return;
    }
    try {
        const res = await fetch(
            `https://api.github.com/repos/${owner}/${repo}/actions/workflows/${CLEANUP_WORKFLOW}/dispatches`,
            {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${token}`,
                    Accept: "application/vnd.github+json",
                    "Content-Type": "application/json",
                    "User-Agent": "cloudsnap-cron",
                },
                body: JSON.stringify({ ref: branch }),
            }
        );
        console.log("tg-cleanup cron: dispatched", JSON.stringify({ repo: `${owner}/${repo}`, branch, status: res.status }));
    } catch (err) {
        console.log("tg-cleanup cron: error", err instanceof Error ? err.message : String(err));
    }
}

export default {
    fetch: handler.fetch,
    async scheduled(event, env) {
        console.log("tg-cleanup cron: fired", JSON.stringify({ cron: event.cron, at: new Date(event.scheduledTime).toISOString() }));
        await dispatchCleanup(env);
    },
};
