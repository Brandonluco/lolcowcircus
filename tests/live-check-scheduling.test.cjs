// Run with: node tests/live-check-scheduling.test.cjs
const fs = require("node:fs");
const path = require("node:path");
async function runTests(source, URLSearchParamsImpl) {
  const assert = (condition, message) => { if (!condition) throw Error(message); };
  // Load the actual worker, substituting only the unrelated slot-route import
  // and the module exports to allow an isolated scheduled-handler test.
  const compile = new Function("fetch", "console", "URLSearchParams", source
    .replace(/^import \{ handleSlotRoutes \} from "\.\/slots\.js";\n/m, "")
    .replace("export class ChatRoom", "class ChatRoom")
    .replace("export default {", "const worker = {") + "\nreturn { worker, selectLiveCheckShard };");
  const quiet = { log() {}, warn() {} };
  const { selectLiveCheckShard } = compile(null, quiet, URLSearchParamsImpl);
  for (const interval of [15, 7.5]) {
    for (const n of [0, 1, 30, 31, 50, 60, 61, 90, 200]) {
      const rows = Array.from({ length: n }, (_, i) => i);
      const count = Math.max(2, Math.ceil(n / 30));
      const seen = [];
      for (let slot = 0; slot < count; slot++) {
        const shard = selectLiveCheckShard(rows, slot * interval * 60_000, interval);
        assert(shard.rows.length <= 30, "Channel budget exceeded");
        seen.push(...shard.rows);
      }
      assert(seen.length === n && new Set(seen).size === n, "Rotation missed or duplicated rows");
    }
  }
  const roster = Array.from({length: 50}, (_, i) => ({
    id: i, embed_channel_id: "UC" + i, youtube_live_video_id: null,
    latest_video_id: null, youtube_live_dismissed_video_id: i === 6 ? "v6" : null,
    platform: "youtube", channel: "UC" + i, kick_channel: "slug" + i,
    kick_is_live: i === 8 ? 1 : 0, kick_live_dismissed: i === 6 || i === 8 ? 1 : 0
  }));
  const checks = [];
  for (const [platform, minute] of [["youtube",0],["kick",2],["kick",9],["youtube",15],["kick",17],["kick",24]]) {
    const calls = [], writes = [], waits = [];
    const cron = platform === "youtube" ? "*/15 * * * *" : "2,9,17,24,32,39,47,54 * * * *";
    const respond = (data, status = 200) => ({ok: status === 200, status, json: async () => data});
    const mockFetch = async (url, options) => {
      assert(options.redirect === "manual", "Use Workers-compatible manual redirects; never follow redirects");
      calls.push(url);
      if (url.includes("/playlistItems?")) {
        const id = Number(url.match(/playlistId=UU(\d+)/)[1]);
        if (id === 0) return respond({error: "playlistNotFound"}, 404);
        if (id === 12) return respond({}, 302);
        return respond({items:[{snippet:{resourceId:{videoId:"v"+id}}}]});
      }
      if (url.includes("/youtube/v3/videos?")) {
        const ids = url.match(/&id=([^&]+)/)[1].split(",");
        return respond({items:ids.map(id=>({id,snippet:{liveBroadcastContent:"live",publishedAt:"2026-12-02"}}))});
      }
      if (url.includes("/oauth/token")) return respond({access_token:"test-token"});
      if (url.includes("/channels?")) {
        const id = Number(url.match(/slug=slug(\d+)/)[1]);
        if (id === 0) return respond({}, 503);
        if (id === 12) return respond({}, 302);
        if (id === 2) throw Error("network unavailable");
        return respond({data:[{stream:{is_live:id !== 8}}]});
      }
      throw Error("Unexpected fetch: " + url);
    };
    const env = {YOUTUBE_API_KEY:"test",KICK_CLIENT_ID:"test",KICK_CLIENT_SECRET:"test",
      DB:{prepare(sql){
        return {all:async()=>({results:roster}),
          bind(...args){return {run:async()=>{
            if (sql.includes("instagram_is_live")) {writes.push({platform:"instagram"});return;}
            const id=args[args.length-1];
            if (id===4) throw Error("simulated D1 error");
            writes.push({platform:sql.includes("SET youtube_live_video_id")?"youtube":"kick",id,args});
          }};}
        };
      }}
    };
    const {worker} = compile(mockFetch, quiet, URLSearchParamsImpl);
    await worker.scheduled({cron,scheduledTime:minute*60_000},env,{waitUntil(p){waits.push(p);}});
    await Promise.all(waits);
    assert(calls.length === 26, "Expected exactly 25 channel requests plus one batch/token");
    assert(calls.every(url=>platform==="youtube"?url.includes("googleapis.com"):url.includes("kick.com")), "Platforms share a budget");
    const updates = writes.filter(w=>w.platform===platform);
    const checked = calls.filter(url=>url.includes("/playlistItems?")||url.includes("/channels?")).map(url=>Number(url.match(platform==="youtube"?/playlistId=UU(\d+)/:/slug=slug(\d+)/)[1]));
    assert(checked.length===25, "Wrong shard size");
    if (checked.includes(0)) {
      assert(!updates.some(w=>w.id===0||w.id===4||w.id===12), "Failed or redirected channel should not be written");
      assert(updates.some(w=>w.id===10), "Later channel starved after failure");
      if(platform==="kick") {
        assert(!updates.some(w=>w.id===2||w.id===6), "Network failure/dismissal changed Kick status");
        assert(updates.some(w=>w.id===8&&w.args[0]===0&&w.args[4]===0), "Kick offline did not clear dismissal");
      } else {
        assert(updates.some(w=>w.id===6&&w.args[0]===null), "YouTube dismissal not honoured");
      }
    }
    assert(writes.some(w=>w.platform==="instagram")===(platform==="youtube"), "Instagram cadence changed");
    checks.push({platform,minute,checked});
  }
  for (const platform of ["youtube","kick"]) {
    const groups=checks.filter(c=>c.platform===platform);
    assert(new Set([...groups[0].checked,...groups[1].checked]).size===50,"Missed roster entries");
  }
  return "18 shard coverage/budget cases and six mocked scheduled invocations passed";
}
runTests(fs.readFileSync(path.join(__dirname, "../worker.js"), "utf8"), URLSearchParams)
  .then(message => console.log(message))
  .catch(error => { console.error(error); process.exitCode = 1; });
