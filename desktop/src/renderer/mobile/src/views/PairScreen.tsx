export function PairScreen({ revoked, error, pairing, name, rename }: {
  revoked: boolean; error?: string; pairing: boolean; name: string; rename(s: string): void;
}) {
  return <main className="pair-screen"><img src="/mobile/icons/192.png" alt="" width="60" height="60"/>
    <h1>heyClaude</h1><p>{pairing ? "正在与电脑配对…" : revoked ? "这台手机的访问已被撤销或失效，请在电脑上打开 设置 → 手机访问 重新扫码" : "在电脑上打开 设置 → 手机访问 扫码"}</p>
    {error && <p role="alert">{error}</p>}
    {error && <p className="why">二维码 2 分钟内有效、只能用一次。在电脑的 设置 → 手机访问 里点“重新生成”，再用相机扫新的二维码。</p>}
    {!pairing && <label>设备名称<input maxLength={40} value={name} onChange={e => rename(e.target.value)}/></label>}
  </main>;
}
