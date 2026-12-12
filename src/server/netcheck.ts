import { levels, type CheckLevel, type CheckRow, type NetcheckReport } from "../netcheck-report.js";
import { sources, systemIO } from "./netcheck-io.js";

type Observation<T> = { row: CheckRow; data?: T };
function mark(row: CheckRow, level: CheckLevel, note: string) {
  if (levels.indexOf(level) >= levels.indexOf(row.level)) Object.assign(row, { level, note });
}

export async function checkNetwork(io = systemIO, timeout = 20_000, perProbe = 6500): Promise<NetcheckReport> {
  const checkedAt = new Date().toISOString(), deadline = AbortSignal.timeout(timeout);
  const rows: CheckRow[] = [];
  async function probe<T>(item: string, source: string, run: (signal: AbortSignal) => Promise<T>, format: (data: T) => string): Promise<Observation<T>> {
    const started = performance.now(), signal = AbortSignal.any([deadline, AbortSignal.timeout(perProbe)]);
    const row: CheckRow = { item, source, value: "—", ok: false, ms: 0, level: "提示", note: "未取得有效结果。" };
    rows.push(row);
    let stop: (() => void) | undefined;
    try {
      signal.throwIfAborted();
      const expired = new Promise<never>((_, reject) => { stop = () => reject(signal.reason); signal.addEventListener("abort", stop, { once: true }); });
      const data = await Promise.race([expired, run(signal)]);
      Object.assign(row, { value: format(data), ok: true, level: "一致", note: "已取得观测值。" });
      return { row, data };
    } catch (error) {
      if (signal.aborted) row.note = "检查超时。";
      // A connected UDP socket reports an ICMP "port unreachable" as ECONNREFUSED: the packet was rejected, not lost.
      else if ((error as NodeJS.ErrnoException)?.code === "ECONNREFUSED") Object.assign(row, { refused: true, note: "被拒绝（收到 ICMP 不可达）。" });
      return { row };
    }
    finally { if (stop) signal.removeEventListener("abort", stop); row.ms = Math.round(performance.now() - started); }
  }
  function geo(item: string, ip: string, provider: typeof sources.geo[number]) {
    return probe(item, `${provider} · ${ip}`, signal => io.geo(provider, ip, signal), data => [data.country, data.region, data.city, data.asn, data.org, data.zone].filter(Boolean).join(" · "));
  }
  const tcpTask = Promise.all(sources.tcp.map(url => probe("TCP 出口 IPv4", url, signal => io.ip(url, 4, signal), String)));
  const v6Task = probe("IPv6 出口", sources.ipv6, signal => io.ip(sources.ipv6, 6, signal), String);
  const dnsTask = Promise.all(sources.dns.map(host => probe("DNS 解析器出口", host, signal => io.dns(host, signal), data => [...data.ips, ...data.ecs].join(" · "))));
  const [tcp, v6, dns, udp, local, geoGroups, geo6, resolverGeos] = await Promise.all([
    tcpTask, v6Task, dnsTask,
    Promise.all(sources.stun.map(([host, port]) => probe("UDP 出口", `${host}:${port}`, signal => io.stun(host, port, signal), data => `${data.ip.includes(":") ? `[${data.ip}]` : data.ip}:${data.port}`))),
    probe("服务器时区及语言", "Intl / 环境变量", io.local, data => `${data.zone} · TZ=${data.tz || "未设"} · LANG=${data.lang || "未设"} · LC_ALL=${data.lcAll || "未设"} · ${data.locale}`),
    tcpTask.then(results => Promise.all([...new Set(results.flatMap(result => result.data ? [result.data] : []))].map(async ip => {
      const group = await Promise.all(sources.geo.slice(0, 2).map(provider => geo("IPv4 出口位置", ip, provider)));
      if (group.every(result => result.data)) return group;
      const backup = await geo("IPv4 出口位置", ip, sources.geo[2]);
      if (backup.data) for (const result of group) if (!result.data) Object.assign(result.row, { level: "一致", note: `未取得结果，已由 ${sources.geo[2]} 补上。` });
      return [...group, backup];
    }))),
    v6Task.then(result => result.data ? geo("IPv6 出口位置", result.data, sources.geo[0]) : undefined),
    dnsTask.then(results => Promise.all([...new Set(results.flatMap(result => result.data?.ips ?? []))].map(ip => geo("DNS 出口位置", ip, sources.geo[0])))),
    probe("系统解析器", "/etc/resolv.conf", io.nameservers, data => data.join("、") || "未列出"),
    probe("进程解析器", "dns.getServers()", io.servers, data => data.join("、") || "未列出"),
  ]);
  const ipv4s = tcp.flatMap(result => result.data ? [result.data] : []), primary = ipv4s[0];
  const conflicting = new Set(ipv4s).size > 1;
  for (const { row, data } of tcp) if (data) {
    if (conflicting) mark(row, "警告", "两个 HTTPS 来源看到的 IPv4 不同。");
    else if (ipv4s.length === 1) mark(row, "提示", "仅一个来源成功，无法交叉验证。");
    else row.note = "两个 HTTPS 来源看到相同的 IPv4。";
  }
  if (!v6.data) Object.assign(v6.row, { level: "一致", note: "未测得 IPv6 出口；仅有 IPv4 也属正常。" });
  for (const { row, data } of udp) {
    if (!data && udp.every(result => !result.data)) {
      if (udp.some(result => (result.row as { refused?: boolean }).refused)) mark(row, "提示", "UDP 被拒绝（收到 ICMP 不可达），这条路径没有 UDP 出口：WebRTC 会回退到 TCP 中继或失败，也不会有绕过代理的 UDP 泄漏。");
      else mark(row, "提示", "两个 STUN 目标均未响应；UDP 可能被丢弃，WebRTC 可能回退或失败。");
    }
    if (data && (!primary || conflicting && ipv4s.includes(data.ip))) mark(row, "提示", "没有唯一的 TCP 基准，无法确认路径一致。");
    else if (data && !ipv4s.includes(data.ip)) mark(row, "严重", "UDP 公网 IP 不同于 TCP 出口，UDP 未走同一出口。");
    else if (data) row.note = "UDP 与 TCP 的公网 IP 相同。";
  }
  for (const result of dns) if (result.data && !result.data.ips.length) mark(result.row, "提示", "只返回了 ECS 网段，不能据此确定递归解析器出口。");
  for (const group of geoGroups) {
    if (new Set(group.flatMap(result => result.data ? [result.data.country] : [])).size > 1) {
      for (const result of group) mark(result.row, "警告", "两个地理数据库对同一 IPv4 的国家判断不同。");
    }
  }
  const known = (geoGroups[0] ?? []).flatMap(result => result.data ? [result.data] : []), base = known[0];
  const asn = known.find(data => data.asn)?.asn, zone = known.find(data => data.zone)?.zone;
  const countries = new Set(known.map(data => data.country));
  for (const result of [geo6, ...resolverGeos]) {
    if (!result?.data) continue;
    const dnsGeo = result !== geo6;
    if (!base || conflicting || countries.size > 1) mark(result.row, "提示", "TCP 出口位置缺少可靠基准，无法比较。");
    else if (result.data.country !== base.country) mark(result.row, "警告", dnsGeo ? "递归解析器与 TCP 出口国家不同，可能存在 DNS 泄漏。" : "IPv6 与 IPv4 出口国家不同。");
    else if (!asn || !result.data.asn) mark(result.row, "提示", "缺少 ASN，无法比较运营商网络。");
    else if (result.data.asn !== asn) mark(result.row, dnsGeo ? "提示" : "警告", dnsGeo ? "递归解析器与 TCP 出口同国，但 ASN 不同。" : "IPv6 与 IPv4 出口 ASN 不同。");
    else result.row.note = "与 IPv4 出口的国家及 ASN 相同。";
  }
  if (local.data) {
    if (!zone) mark(local.row, "提示", "缺少出口时区，无法比较。");
    else {
      try {
        const canonical = (timeZone: string) => new Intl.DateTimeFormat("en", { timeZone }).resolvedOptions().timeZone;
        if (canonical(local.data.zone) !== canonical(zone)) mark(local.row, "提示", "服务器系统时区与出口 IP 所在时区不同。");
        else local.row.note = "服务器时区与出口时区相符。";
      } catch { mark(local.row, "提示", "时区名称无法识别，不能比较。"); }
    }
  }
  const level = rows.reduce<CheckLevel>((highest, row) => levels.indexOf(row.level) > levels.indexOf(highest) ? row.level : highest, "一致");
  const country = base ? new Intl.DisplayNames(["zh-CN"], { type: "region" }).of(base.country) : undefined;
  const summary = `${level === "一致" ? "出口一致" : level}：${[country, asn, primary || "未测得 TCP 出口"].filter(Boolean).join(" · ")}`;
  return { checkedAt, level, summary, rows };
}

export function cachedNetcheck(run = checkNetwork, now = Date.now) {
  let pending: Promise<NetcheckReport> | undefined, cached: NetcheckReport | undefined, until = 0;
  return () => {
    if (cached && now() < until) return Promise.resolve(cached);
    return pending ??= run().then(result => { cached = result; until = now() + 30_000; return result; }).finally(() => { pending = undefined; });
  };
}
