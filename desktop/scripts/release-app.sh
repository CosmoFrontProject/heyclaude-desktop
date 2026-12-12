#!/usr/bin/env bash
# release-app.sh — 所有者在 Mac 上构建、签名、核对并发布 heyClaude。只有 publish 调用 gh。
#
#   release-app.sh keygen [--dir ~/heyclaude-release]
#       用 ssh-keygen 生成发布签名密钥（Ed25519）；口令由 ssh-keygen 在本终端里问，没有口令的钥一律拒收。
#       打印公钥与构建时要填的 HEYCLAUDE_UPDATE_KEYS 值。
#
#   release-app.sh build --commit <提交> --release <YYYYMMDDNN> --version <标签> --update <github:owner/repo 或 https://…/> --key <release_ed25519.pub>
#                        --out <新目录> [--identity <codesign 身份>]
#       把 <提交> 用 git archive 导出两份（<out>/src1、<out>/src2，路径不同），各自 npm ci --prefer-offline（锁文件里的版本和完整性哈希说了算；
#       缓存里没有的包从 npm 源下载），各自打包（scripts/package-app.mjs，发布值经环境变量写进程序）。两份 .app 必须相同：
#       每个文件、链接和权限逐字节相同，只允许 Mach-O 文件的签名不同而 CodeDirectory 哈希（cdhash）相同
#       （scripts/release-tool.ts compare）。再运行构建出的 .app 的自检，用 ditto 打成 files/heyClaude-<序号>-darwin-arm64.zip，
#       写 BUILD.txt。同一份编译结果再打 Windows x64、arm64 便携包（各两份，同样逐文件比对；Windows 程序在 Mac 上跑不了自检，
#       改为核对它的 app.asar 里 out/ 的每个文件与通过自检的 macOS 包相同：release-tool.ts same-code），打成
#       files/heyClaude-<序号>-win32-<arch>.zip，一起写进 BUILD.txt 和签名清单。Windows 便携包由签名清单和包哈希验证。
#       WINDOWS_ARCHES="" 时只打 macOS。--identity 默认 "-"（ad-hoc；见 docs/details.md「打包」：每次构建身份不同，钥匙串会再问一次）。
#       给了 --identity（正式发布用固定的自签证书，2026-12-09 起）时：两份仍按 ad-hoc 打包并逐字节比对，比对通过后再用这个
#       身份给第一份重新签名（证书签名带签名时刻，签过的两份没法逐字节比），BUILD.txt 多一行 signed designated => …。
#       （用 --src <仓库目录> 代替 --commit 时复制那棵树（不含 node_modules）：只用来试这个脚本，BUILD.txt 写明
#       TEST ONLY，sign 也不签。）
#
#   release-app.sh sign --dir <out> (--rollout <列表> | --withdraw) [--expires-days 60] [--key ~/heyclaude-release/release_ed25519]
#                       [--source <github:owner/repo 或 https://…/>] [--source-changed]
#       为 <out>/files 写清单，用 ssh-keygen -Y sign -n heyclaude-release 签名（它问口令；SSH_AUTH_SOCK 被清空，不经
#       agent），拼出 release.json，再用 ssh-keygen -Y verify 与 release-tool.ts verify（客户端同一套检查）各核对一次。
#       每次签名写一个新的 <out>/publish-<UTC 时刻>/，不覆盖任何东西。<列表> 用逗号分隔，每项是 * 或设置里显示的本机标识。
#       只签 --commit 的构建：BUILD.txt 第一行不是 commit <40 位提交号> 就在问口令之前停，没有放行的开关。
#       更新源（2026-11-27）：每次签名都把 BUILD.txt 里 selfcheck 一行的 url、keys 写成清单的 source。还停在旧更新地址
#       上的客户端只接受清单写明了更新源的版本，所以换过地址之后每一版都要写，不只是换的那一版（0.4.13 漏了，
#       0.4.11 及更早的电脑装不上）。签名前核对构建的更新源：url 必须是 --source（默认
#       github:CosmoFrontProject/heyclaude-releases），keys 必须正是签名这把钥的指纹；不一致就在问口令之前停，
#       防止 build 时填错 --update 的包把客户端带到别处。确实要换地址或公钥的那一版加 --source-changed。
#       旧参数 --announce-source 仍接受，已经不需要。
#       --withdraw（issue #71）：撤回这一版，rollout 写成没有任何电脑叫这个名字的 withdrawn。签好后用 republish 替换
#       已发布的 release.json；已经下载好它的客户端在下一次检查时丢掉暂存，退出时不装。
#
#   release-app.sh verify --key <release_ed25519.pub> [--files-dir <dir>] <release.json>
#       离线核对一份 release.json（签名、清单规则，可选核对文件的大小与哈希）。
#
#   release-app.sh ledger-line --publish <out>/publish-<时刻>
#       打印这次发布的账本行；上传完成后追加到 ~/heyclaude-release/ledger.jsonl（生产动作，另经批准）。
#
#   release-app.sh publish [--repo <owner/repo>] --notes <更新内容.md> <out>/publish-<时刻>
#       离线核对签名与文件，先建 r<序号> 的草稿，逐个上传安装包（单个失败重试 3 次，间隔 HEYCLAUDE_RELEASE_RETRY_SECONDS，
#       默认 10 秒），全部到齐才转成 latest，再匿名下载验签和核对哈希。
#       默认仓库 CosmoFrontProject/heyclaude-releases，上传内容仅为 release.json 和清单所列安装包。
#       --notes 必填（所有者 2026-11-25 定：每个版本都写更新内容）：给用户看的 Markdown，1 字节到 20 KB，写在发布页
#       “更新内容”下面。发布仓库是公开的：文件里出现 sk-ant- 一类的 key 或私钥头就拒绝；内部地址、服务器名也别写。
#
#   release-app.sh republish [--repo <owner/repo>] <out>/publish-<时刻>
#       issue #71：给 latest 正在提供的 r<序号> 换一份新签的清单（sign --withdraw 撤回，或 sign --rollout 扩大分批名单）。
#       先匿名读 latest 核对：序号相同、文件逐项相同、签名的字节不同；再只用 gh release upload --clobber 替换
#       release.json（安装包不动），最后像 publish 一样匿名回读核对。latest 不是这个序号时拒绝（不把 latest 指回旧版）。
#       GitHub 的下载地址替换后还会返回旧文件一两分钟（2026-11-27 实测约 2 分钟），回读不符时每隔
#       HEYCLAUDE_RELEASE_VERIFY_SECONDS（默认 30 秒）再核对一次，最多 HEYCLAUDE_RELEASE_VERIFY_TRIES（默认 10）次，
#       期间不重复上传。
# 退出码：0 成功，1 失败，2 用法错误。
set -euo pipefail

PROG=release-app.sh
# Windows portable packages built next to the macOS app (set WINDOWS_ARCHES="" to leave them out).
WINDOWS_ARCHES=${WINDOWS_ARCHES-"x64 arm64"}
NAMESPACE=heyclaude-release
HERE=$(cd "$(dirname "$0")" && pwd)
DESKTOP=$(cd "$HERE/.." && pwd)
die() { printf '%s: error: %s\n' "$PROG" "$*" >&2; exit 1; }
usage_err() { printf '%s: %s\nrun %s -h for usage\n' "$PROG" "$*" "$PROG" >&2; exit 2; }
note() { printf '%s: %s\n' "$PROG" "$*"; }
usage() { sed -n '2,/^# 退出码/p' "$0" | sed 's/^# \{0,1\}//'; }
need() { command -v "$1" >/dev/null 2>&1 || die "$1 not found"; }
# tool <desktop dir> <command> ...: scripts/release-tool.ts of that tree (sign and verify use the release's own copy in
# <out>/src1, so the checks are the code the clients run).
tool() { local d=$1; shift; node --import "$d/node_modules/tsx/dist/loader.mjs" "$d/scripts/release-tool.ts" "$@"; }

# key_blob <pub file>: the base64 blob of an ssh-ed25519 public key line.
key_blob() {
	local typ blob rest
	read -r typ blob rest <"$1" || true
	[ "$typ" = ssh-ed25519 ] || die "$1 is not an ssh-ed25519 public key"
	[[ $blob =~ ^AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}=?$ ]] || die "$1: malformed key"
	printf '%s' "$blob"
}

cmd_keygen() {
	local dir="$HOME/heyclaude-release"
	while [ $# -gt 0 ]; do
		case $1 in
			--dir) dir=${2:?}; shift 2 ;;
			*) usage_err "keygen: unexpected argument '$1'" ;;
		esac
	done
	need ssh-keygen
	local key="$dir/release_ed25519"
	[ -e "$key" ] && die "$key already exists; refusing to replace a release key"
	mkdir -p -m 700 "$dir"
	chmod 700 "$dir"
	note "ssh-keygen asks for the passphrase now; type it here, in this terminal (it is never stored elsewhere)"
	env -u SSH_AUTH_SOCK ssh-keygen -t ed25519 -a 100 -C "$NAMESPACE" -f "$key"
	if env -u SSH_AUTH_SOCK ssh-keygen -y -P '' -f "$key" >/dev/null 2>&1; then
		die "$key has no passphrase; move it aside and run keygen again with a passphrase"
	fi
	chmod 600 "$key"
	note "public key: $(cat "$key.pub")"
	note "fingerprint: $(ssh-keygen -l -f "$key.pub")"
	note "build value: HEYCLAUDE_UPDATE_KEYS=$(key_blob "$key.pub")"
}

cmd_build() {
	local commit="" srcdir="" rel="" ver="" url="" pub="" out="" identity="-"
	while [ $# -gt 0 ]; do
		case $1 in
			--commit) commit=${2:?}; shift 2 ;;
			--src) srcdir=${2:?}; shift 2 ;;
			--release) rel=${2:?}; shift 2 ;;
			--version) ver=${2:?}; shift 2 ;;
			--url|--update) url=${2:?}; shift 2 ;;
			--key) pub=${2:?}; shift 2 ;;
			--out) out=${2:?}; shift 2 ;;
			--identity) identity=${2:?}; shift 2 ;;
			*) usage_err "build: unexpected argument '$1'" ;;
		esac
	done
	[ -n "$commit$srcdir" ] && [ -n "$rel" ] && [ -n "$ver" ] && [ -n "$url" ] && [ -n "$pub" ] && [ -n "$out" ] ||
		usage_err "build needs --commit (or --src), --release, --version, --update, --key and --out"
	[ -n "$commit" ] && [ -n "$srcdir" ] && usage_err "--commit and --src exclude each other"
	[[ $rel =~ ^[1-9][0-9]{0,9}$ ]] || usage_err "--release must be 1..9999999999 (YYYYMMDDNN)"
	[[ $ver =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]] || usage_err "--version must be 1-64 of [A-Za-z0-9._-] starting with a letter or digit"
	[[ $url == github:* || $url == https://* ]] || usage_err "--url must be https://<host>[:port]/<path>/ or github:<owner>/<repo>"
	node --input-type=module -e 'import {pathToFileURL} from "node:url"; const {parseBaseUrl} = await import(pathToFileURL(process.argv[1])); parseBaseUrl(process.argv[2]);' "$HERE/update-build-env.mjs" "$url" || usage_err "invalid --update source"
	[ -e "$out" ] && usage_err "--out $out already exists"
	[ "$(uname -s)/$(uname -m)" = Darwin/arm64 ] || die "builds are darwin/arm64 only"
	need git; need node; need npm; need ditto; need shasum; need ssh-keygen
	local blob; blob=$(key_blob "$pub")
	local rev n arch
	mkdir -m 700 "$out" "$out/files"
	out=$(cd "$out" && pwd)
	if [ -n "$commit" ]; then
		local repo; repo=$(git -C "$DESKTOP" rev-parse --show-toplevel)
		rev=$(git -C "$repo" rev-parse --verify "$commit^{commit}") || die "no commit $commit"
		for n in 1 2; do mkdir "$out/src$n"; git -C "$repo" archive --format=tar "$rev" | tar -x -C "$out/src$n"; done
	else
		[ -f "$srcdir/desktop/package.json" ] || usage_err "--src $srcdir is not a heyclaude checkout"
		rev="(tree $srcdir: TEST ONLY, NOT A RELEASE)"
		for n in 1 2; do
			mkdir "$out/src$n"
			(cd "$srcdir" && tar -c --exclude node_modules --exclude desktop/out --exclude desktop/dist-app --exclude .git --exclude dist .) | tar -x -C "$out/src$n"
		done
	fi
	{
		echo "commit $rev"
		echo "release $rel"
		echo "version $ver"
		echo "url $url"
		echo "keys $blob"
		echo "identity $([ "$identity" = - ] && echo ad-hoc || echo "$identity")"
		echo "node $(node --version) npm $(npm --version)"
	} >"$out/BUILD.txt"
	for n in 1 2; do
		note "build $n of 2: npm ci, package"
		(cd "$out/src$n" && npm ci --prefer-offline --no-audit --no-fund --loglevel=error)
		(cd "$out/src$n/desktop" && npm ci --prefer-offline --no-audit --no-fund --loglevel=error)
		(cd "$out/src$n/desktop" && env -u HEYCLAUDE_UPDATE_TEST_LOOPBACK HEYCLAUDE_RELEASE="$rel" HEYCLAUDE_RELEASE_VERSION="$ver" \
			HEYCLAUDE_UPDATE_URL="$url" HEYCLAUDE_UPDATE_KEYS="$blob" HEYCLAUDE_CODESIGN_IDENTITY=- \
			node scripts/package-app.mjs --out "$out/build$n") >"$out/package$n.log"
		# Windows portable packages from the same compiled code (--skip-build reuses the out/ just built for macOS).
		for arch in $WINDOWS_ARCHES; do
			(cd "$out/src$n/desktop" && env -u HEYCLAUDE_UPDATE_TEST_LOOPBACK HEYCLAUDE_RELEASE="$rel" HEYCLAUDE_RELEASE_VERSION="$ver" \
				HEYCLAUDE_UPDATE_URL="$url" HEYCLAUDE_UPDATE_KEYS="$blob" \
				node scripts/package-app.mjs --skip-build --platform win32 --arch "$arch" --out "$out/build$n") >>"$out/package$n.log"
		done
	done
	local app1="$out/build1/heyClaude-darwin-arm64/heyClaude.app" app2="$out/build2/heyClaude-darwin-arm64/heyClaude.app"
	tool "$out/src1/desktop" compare "$app1" "$app2" >"$out/compare.txt" || die "the two builds differ (see $out/compare.txt)"
	cat "$out/compare.txt"
	echo "compare $(head -1 "$out/compare.txt")" >>"$out/BUILD.txt"
	echo "asar $(shasum -a 256 "$app1/Contents/Resources/app.asar" | cut -d' ' -f1)" >>"$out/BUILD.txt"
	# A named identity signs the first build now, after the comparison: both were packaged ad-hoc so that they could be
	# compared byte for byte (a certificate's signature carries its signing time; see package-app.mjs signApp). What is
	# signed is exactly what was compared: signing changes signatures and seals, not the code or the asar.
	if [ "$identity" != - ]; then
		note "signing build 1 with $identity (the Keychain may ask to let codesign use the key)"
		local designated
		designated=$(cd "$out/src1/desktop" && HEYCLAUDE_CODESIGN_IDENTITY="$identity" node scripts/package-app.mjs --sign-app "$app1" | grep '^designated ') ||
			die "could not sign $app1 with $identity"
		[ "$(shasum -a 256 "$app1/Contents/Resources/app.asar" | cut -d' ' -f1)" = "$(shasum -a 256 "$app2/Contents/Resources/app.asar" | cut -d' ' -f1)" ] ||
			die "signing changed app.asar"
		echo "signed $designated" >>"$out/BUILD.txt"
		note "$designated"
	fi
	local fp; fp=$(ssh-keygen -l -E sha256 -f "$pub" | awk '{print $2}')
	local want="release=$rel version=$ver source=yes url=$url keys=$fp"
	local sc; sc=$(env -i PATH=/usr/bin:/bin HOME="$HOME" TMPDIR="${TMPDIR:-/tmp}" "$app1/Contents/MacOS/heyClaude" --heyclaude-update-self-check | grep '^release=')
	[ "$sc" = "$want" ] || die "self-check says '$sc', want '$want'"
	echo "selfcheck $sc" >>"$out/BUILD.txt"
	local f="heyClaude-$rel-darwin-arm64.zip"
	ditto -c -k --keepParent "$app1" "$out/files/$f"
	echo "file darwin/arm64 $f $(wc -c <"$out/files/$f" | tr -d ' ') $(shasum -a 256 "$out/files/$f" | cut -d' ' -f1)" >>"$out/BUILD.txt"
	# Windows: the two builds must match, and carry exactly the code of the macOS app whose self-check just passed
	# (a Windows app cannot run here). The Windows updater verifies the signed archive hash before running its own self-check.
	local win
	for arch in $WINDOWS_ARCHES; do
		win="heyClaude-win32-$arch"
		tool "$out/src1/desktop" compare "$out/build1/$win" "$out/build2/$win" >"$out/compare-win32-$arch.txt" ||
			die "the two Windows $arch builds differ (see $out/compare-win32-$arch.txt)"
		echo "compare-win32/$arch $(head -1 "$out/compare-win32-$arch.txt")" >>"$out/BUILD.txt"
		tool "$out/src1/desktop" same-code "$app1/Contents/Resources/app.asar" "$out/build1/$win/resources/app.asar" >"$out/same-code-win32-$arch.txt" ||
			die "the Windows $arch app does not carry the macOS app's code (see $out/same-code-win32-$arch.txt)"
		echo "same-code-win32/$arch $(head -1 "$out/same-code-win32-$arch.txt")" >>"$out/BUILD.txt"
		f="heyClaude-$rel-win32-$arch.zip"
		(cd "$out/build1" && ditto -c -k --norsrc --noextattr --noacl --keepParent "$win" "$out/files/$f")
		echo "file win32/$arch $f $(wc -c <"$out/files/$f" | tr -d ' ') $(shasum -a 256 "$out/files/$f" | cut -d' ' -f1)" >>"$out/BUILD.txt"
	done
	note "built release $rel ($ver) from $rev in $out"
	note "self-check: $sc"
}

cmd_sign() {
	local dir="" rollout="" days=60 key="$HOME/heyclaude-release/release_ed25519" withdraw=""
	local source="github:CosmoFrontProject/heyclaude-releases" changed=""
	while [ $# -gt 0 ]; do
		case $1 in
			--dir) dir=${2:?}; shift 2 ;;
			--rollout) rollout=${2:?}; shift 2 ;;
			--withdraw) withdraw=1; shift ;;
			--expires-days) days=${2:?}; shift 2 ;;
			--key) key=${2:?}; shift 2 ;;
			--source) source=${2:?}; shift 2 ;;
			--source-changed) changed=1; shift ;;
			--announce-source) shift ;; # always announced now
			*) usage_err "sign: unexpected argument '$1'" ;;
		esac
	done
	[ -n "$withdraw" ] && [ -n "$rollout" ] && usage_err "--withdraw and --rollout exclude each other"
	# Issue #71: a device name no client has (release-tool.ts WITHDRAWN). Passed as an ordinary rollout list, so the
	# build's own (possibly older) release-tool.ts signs it unchanged.
	[ -n "$withdraw" ] && rollout=withdrawn
	[ -n "$dir" ] && [ -n "$rollout" ] || usage_err "sign needs --dir and --rollout (or --withdraw)"
	[[ $days =~ ^[1-9][0-9]{0,2}$ ]] || usage_err "--expires-days must be 1..999"
	[ -f "$dir/BUILD.txt" ] || die "$dir/BUILD.txt missing: run build first"
	dir=$(cd "$dir" && pwd)
	local first="" commit_re='^commit [0-9a-f]{40}$'
	IFS= read -r first <"$dir/BUILD.txt" || true
	[[ $first =~ $commit_re ]] ||
		die "$dir/BUILD.txt opens with '$first', not 'commit <40-hex hash>': sign only signs --commit builds (a --src build is TEST ONLY)"
	[ -f "$key" ] && [ -f "$key.pub" ] || die "release key $key (and $key.pub) not found"
	need ssh-keygen; need node
	# The update source built into this package, as its self-check printed it. Every manifest announces it: clients
	# still on an earlier source accept a release only when its manifest names the new one (0.4.13 was signed without
	# it and 0.4.11 and older refused it). Announcing makes clients follow whatever the package says, so a package
	# built with the wrong --update or key is stopped here instead, before the passphrase.
	local sc="" built_url built_keys fp source_re=' source=yes url=([^ ]+) keys=([^ ]+)$'
	sc=$(grep -m1 '^selfcheck ' "$dir/BUILD.txt" || true)
	[[ $sc =~ $source_re ]] || die "$dir/BUILD.txt has no 'selfcheck … source=yes url=… keys=…' line: the build's update source is unknown"
	built_url=${BASH_REMATCH[1]} built_keys=${BASH_REMATCH[2]}
	fp=$(ssh-keygen -l -E sha256 -f "$key.pub" | awk '{print $2}')
	if [ -z "$changed" ] && { [ "$built_url" != "$source" ] || [ "$built_keys" != "$fp" ]; }; then
		die "这个构建的更新源是 url=${built_url} keys=${built_keys}，预期是 url=${source} keys=${fp}。build 时 --update 或 --key 填错了就重新构建；这一版确实要换更新地址或公钥，加 --source-changed 再签。"
	fi
	local own="$dir/src1/desktop"
	[ -f "$own/scripts/release-tool.ts" ] && [ -d "$own/node_modules/tsx" ] || die "$own: the build's own source (with node_modules) is missing"
	local pubdir; pubdir="$dir/publish-$(date -u +%Y%m%dT%H%M%SZ)"
	mkdir -m 700 "$pubdir"
	local args=(manifest --build "$dir/BUILD.txt" --rollout "$rollout" --expires-days "$days" --out "$pubdir/manifest.json")
	args+=(--announce-source)
	tool "$own" "${args[@]}"
	note "ssh-keygen asks for the release key's passphrase now; type it here, in this terminal"
	env -u SSH_AUTH_SOCK ssh-keygen -Y sign -f "$key" -n "$NAMESPACE" "$pubdir/manifest.json"
	printf 'release namespaces="%s" %s\n' "$NAMESPACE" "$(cut -d' ' -f1,2 "$key.pub")" >"$pubdir/allowed_signers"
	env -u SSH_AUTH_SOCK ssh-keygen -Y verify -f "$pubdir/allowed_signers" -I release -n "$NAMESPACE" -s "$pubdir/manifest.json.sig" <"$pubdir/manifest.json" ||
		die "ssh-keygen -Y verify failed"
	tool "$own" envelope --manifest "$pubdir/manifest.json" --sig "$pubdir/manifest.json.sig" --out "$pubdir/release.json"
	tool "$own" verify --key "$key.pub" --files-dir "$dir/files" "$pubdir/release.json" | tee "$pubdir/verify.txt"
	cut -d' ' -f1,2 "$key.pub" >"$pubdir/release.pub"
	note "signed: $pubdir (publish this directory)"
}

cmd_verify() { need node; tool "$DESKTOP" verify "$@"; }

cmd_publish() (
	local repo=CosmoFrontProject/heyclaude-releases dir="" notes="" arg
	while [ $# -gt 0 ]; do
		case $1 in
			--repo) repo=${2:?}; shift 2 ;;
			--notes) notes=${2:?}; shift 2 ;;
			--*) usage_err "publish: unexpected option '$1'" ;;
			*) [ -z "$dir" ] || usage_err "publish needs one sign output directory"; dir=$1; shift ;;
		esac
	done
	[ -n "$dir" ] && [ -d "$dir" ] || usage_err "publish needs the publish-<timestamp> directory from sign"
	# Every release says what changed (owner's decision 2026-11-25). Checked before anything reaches GitHub.
	[ -n "$notes" ] || usage_err "publish needs --notes <file>: what changed in this release, for users (Markdown)"
	[ -f "$notes" ] && [ -r "$notes" ] || usage_err "publish: --notes file not found: $notes"
	local notes_size; notes_size=$(wc -c <"$notes" | tr -d ' ')
	[ "$notes_size" -ge 1 ] && [ "$notes_size" -le 20000 ] || usage_err "publish: --notes must be 1 byte to 20 KB (it is ${notes_size} bytes)"
	if grep -Eq 'sk-ant-|BEGIN [A-Z ]*PRIVATE KEY' "$notes"; then die "--notes 文件里有 key 或私钥的样子；发布仓库是公开的，删掉后再发布。"; fi
	dir=$(cd "$dir" && pwd)
	need node; need gh
	local tmp; tmp=$(mktemp -d)
	trap 'rm -rf "$tmp"' EXIT
	tool "$DESKTOP" publish-info --repo "$repo" "$dir" >"$tmp/assets" || die "本地产物核对失败，请检查签名目录和同级 files 目录再发布。"
	local rel ver assets=("$dir/release.json")
	{
		IFS= read -r rel
		IFS= read -r ver
		while IFS= read -r arg; do assets+=("$dir/../files/$arg"); done
	} <"$tmp/assets"
	{
		printf 'heyClaude %s（发布 %s）。附件里是 macOS（Apple 芯片）和 Windows（x64、arm64）的安装包；已安装的会自动更新。\n\n## 更新内容\n\n' "$ver" "$rel"
		cat "$notes"
	} >"$tmp/notes"
	# 2026-11-25: one big upload sometimes stalls (GitHub answers HTTP 408), and a single `release create` with every asset
	# then fails as a whole. So: a draft first (clients keep the previous latest), each asset on its own with retries
	# (--clobber replaces a partial one), and only with every asset in place the draft becomes the latest release.
	local gh_env=(env GH_HOST=github.com GH_DEBUG= GH_PROMPT_DISABLED=1)
	"${gh_env[@]}" gh release create "r$rel" --repo "$repo" --title "$ver (r$rel)" --notes-file "$tmp/notes" --draft ||
		die "创建或上传失败。请先检查 $repo 的 r${rel}；若是此次遗留的草稿，可删除后重试。"
	local asset try wait=${HEYCLAUDE_RELEASE_RETRY_SECONDS:-10}
	for asset in "${assets[@]}"; do
		for try in 1 2 3; do
			"${gh_env[@]}" gh release upload "r$rel" --repo "$repo" --clobber "$asset" && break
			[ "$try" -lt 3 ] || die "上传 $(basename "$asset") 连续失败 3 次。草稿 r${rel} 留在 $repo，没有发布，客户端仍用上一版；网络恢复后删掉草稿再重试。"
			note "上传 $(basename "$asset") 失败（第 ${try} 次），${wait} 秒后重试"
			sleep "$wait"
		done
	done
	"${gh_env[@]}" gh release edit "r$rel" --repo "$repo" --draft=false --latest ||
		die "安装包都已传到草稿 r${rel}，但转成正式发布失败。请到 $repo 检查：手动发布并设为 latest，或删掉草稿重试。"
	tool "$DESKTOP" verify-remote --repo "$repo" "$dir" ||
		die "Release 已创建，公开下载核对失败。请检查 latest、公开权限和附件，再用 release-tool.ts verify-remote --repo $repo 核对同一签名目录。确认是坏发布后用 sign --withdraw 和 republish 撤回（不要把 latest 指回旧版），见 docs/details.md「发布」。"
	note "已发布并验证 $repo 的 r$rel"
)

# Issue #71: replace release.json of the release latest serves with a newly signed manifest (withdraw, wider rollout).
cmd_republish() (
	local repo=CosmoFrontProject/heyclaude-releases dir=""
	while [ $# -gt 0 ]; do
		case $1 in
			--repo) repo=${2:?}; shift 2 ;;
			--*) usage_err "republish: unexpected option '$1'" ;;
			*) [ -z "$dir" ] || usage_err "republish needs one sign output directory"; dir=$1; shift ;;
		esac
	done
	[ -n "$dir" ] && [ -f "$dir/release.json" ] || usage_err "republish needs the publish-<timestamp> directory from sign"
	dir=$(cd "$dir" && pwd)
	need node; need gh
	local rel
	rel=$(tool "$DESKTOP" republish-info --repo "$repo" "$dir") ||
		die "核对失败，没有上传。republish 只替换 latest 正在提供的那个序号的清单，文件必须与已发布的相同。"
	[[ $rel =~ ^[1-9][0-9]{0,9}$ ]] || die "unexpected release number '$rel'"
	GH_HOST=github.com GH_DEBUG= GH_PROMPT_DISABLED=1 gh release upload "r$rel" --repo "$repo" --clobber "$dir/release.json" ||
		die "替换 r$rel 的 release.json 失败。请检查 $repo 的 r$rel 是否还有 release.json；缺了就用同一签名目录重试 republish。"
	# The download URL keeps serving the replaced file for a minute or two (measured 2026-11-27: about 2 minutes), so a
	# mismatch right after the upload is expected. Check again for a while; nothing is uploaded twice.
	local try tries=${HEYCLAUDE_RELEASE_VERIFY_TRIES:-10} wait=${HEYCLAUDE_RELEASE_VERIFY_SECONDS:-30} verified=""
	[[ $tries =~ ^[1-9][0-9]?$ ]] && [[ $wait =~ ^[0-9]{1,3}$ ]] || die "HEYCLAUDE_RELEASE_VERIFY_TRIES must be 1..99 and HEYCLAUDE_RELEASE_VERIFY_SECONDS 0..999"
	for ((try = 1; try <= tries; try++)); do
		if tool "$DESKTOP" verify-remote --repo "$repo" "$dir"; then verified=1; break; fi
		if [ "$try" -lt "$tries" ]; then
			note "公开地址还没有换成新清单（GitHub 的下载地址会缓存一两分钟），${wait} 秒后再核对（第 ${try}/${tries} 次，不会重复上传）"
			sleep "$wait"
		fi
	done
	[ -n "$verified" ] ||
		die "已上传，公开下载核对失败。请检查 r$rel 的 release.json，再用 release-tool.ts verify-remote --repo $repo 核对同一签名目录。"
	note "已替换并验证 $repo 的 r$rel 的清单"
)

cmd_ledger_line() {
	local pubdir=""
	while [ $# -gt 0 ]; do
		case $1 in
			--publish) pubdir=${2:?}; shift 2 ;;
			*) usage_err "ledger-line: unexpected argument '$1'" ;;
		esac
	done
	[ -f "$pubdir/manifest.json" ] && [ -f "$pubdir/verify.txt" ] || usage_err "ledger-line needs --publish <dir> from sign"
	tool "$DESKTOP" ledger-line --manifest "$pubdir/manifest.json"
}

[ $# -gt 0 ] || usage_err "missing command"
case $1 in
	-h|--help|help) usage ;;
	keygen) shift; cmd_keygen "$@" ;;
	build) shift; cmd_build "$@" ;;
	sign) shift; cmd_sign "$@" ;;
	publish) shift; cmd_publish "$@" ;;
	republish) shift; cmd_republish "$@" ;;
	verify) shift; cmd_verify "$@" ;;
	ledger-line) shift; cmd_ledger_line "$@" ;;
	*) usage_err "unknown command '$1'" ;;
esac
