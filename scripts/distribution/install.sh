#!/usr/bin/env bash
# 新格式安装器 v2：读取平台共用渠道/清单，只下载完整服务包；不转换旧 SEA/registry 产物。
set -euo pipefail
set -f
umask 077
export LC_ALL=C
unset TAR_OPTIONS NODE_OPTIONS NODE_PATH NODE_REPL_EXTERNAL_MODULE
keiko_default_source=github
keiko_source=
keiko_registry_arg=
keiko_registry=
keiko_channel=stable
keiko_version=
keiko_install_dir=
keiko_bin_dir="$HOME/.local/bin"
keiko_data_root=
keiko_scope=
keiko_cli_only=0
keiko_modify_path=1
keiko_work=
keiko_die() { echo "Keiko: $*" >&2; exit 1; }
keiko_cleanup() { [[ -z $keiko_work ]] || rm -rf -- "$keiko_work"; }
trap keiko_cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP
# 只在原用户环境完成下载和程序写入，系统服务由 CLI 按需单独提权。
if [[ $EUID == 0 ]]; then
  keiko_die 'Run this installer as the service account without sudo; service registration requests sudo separately.'
fi
while [[ $# -gt 0 ]]; do
  case $1 in
    --help|-h)
      cat <<HELP
Keiko service installer v2 (distribution manifest v2)
Usage: bash install.sh [--source github|newrankcn] [--version <version>] [--channel <channel>]
  [--registry <preset-or-https-root>] [--install-dir <path>] [--bin-dir <path>]
  [--data-root <path>] [--scope user|system] [--cli-only] [--no-modify-path]
Sources: github (GitHub Releases), newrankcn (Aliyun OSS mirror for China); default: $keiko_default_source.
Requires Bash, curl, tar, awk and OpenSSL; does not require an installed Node/npm.
HELP
      exit 0 ;;
    --cli-only) keiko_cli_only=1; shift ;;
    --no-modify-path) keiko_modify_path=0; shift ;;
    --source|--version|--channel|--registry|--install-dir|--bin-dir|--data-root|--scope)
      [[ $# -gt 1 && -n $2 && $2 != --* ]] || keiko_die "Missing value for $1"
      case $1 in
        --source) keiko_source=$2 ;;
        --version) keiko_version=$2 ;;
        --channel) keiko_channel=$2 ;;
        --registry) keiko_registry_arg=$2 ;;
        --install-dir) keiko_install_dir=$2 ;;
        --bin-dir) keiko_bin_dir=$2 ;;
        --data-root) keiko_data_root=$2 ;;
        --scope) keiko_scope=$2 ;;
      esac
      shift 2 ;;
    *) keiko_die "Unknown argument: $1" ;;
  esac
done
for keiko_tool in curl tar awk openssl; do command -v "$keiko_tool" >/dev/null || keiko_die "Required system command is missing: $keiko_tool"; done
case $(uname -s) in
  Darwin)
    keiko_platform=darwin
    [[ -n $keiko_install_dir ]] || keiko_install_dir="$HOME/Library/Application Support/KeikoService"
    keiko_arch=$(uname -m)
    if [[ $keiko_arch == x86_64 ]] && [[ $(sysctl -in hw.optional.arm64 2>/dev/null || true) == 1 ]]; then keiko_arch=arm64; fi ;;
  Linux)
    keiko_platform=linux
    getconf GNU_LIBC_VERSION >/dev/null 2>&1 || keiko_die 'Only glibc Linux is supported'
    [[ -n $keiko_install_dir ]] || keiko_install_dir="$HOME/.local/share/keiko-service"
    keiko_arch=$(uname -m) ;;
  *) keiko_die 'Use the Windows installer for Windows; supported Unix targets are macOS and glibc Linux' ;;
esac
case $keiko_arch in x86_64|amd64) keiko_arch=x64 ;; arm64|aarch64) keiko_arch=arm64 ;; *) keiko_die 'Only x64/arm64 are supported' ;; esac
keiko_target="$keiko_platform-$keiko_arch"
[[ -z $keiko_scope || ( $keiko_platform == linux && ( $keiko_scope == user || $keiko_scope == system ) ) ]] || keiko_die 'Invalid service scope'
[[ $keiko_channel =~ ^[A-Za-z][A-Za-z0-9._-]{0,127}$ ]] || keiko_die 'Invalid channel'
[[ $keiko_channel != latest ]] || keiko_channel=stable
keiko_resolve_preset() {
  case $1 in
    github) printf '%s' 'https://github.com/newrankcn/keiko/releases/' ;;
    newrankcn) printf '%s' 'https://niop-github-obj.newrank.cn/keiko/releases/' ;;
    *) return 1 ;;
  esac
}
if [[ -n $keiko_source && -n $keiko_registry_arg ]]; then
  keiko_die 'Cannot specify both --source and --registry'
fi
if [[ -n $keiko_source ]]; then
  keiko_registry=$(keiko_resolve_preset "$keiko_source") || keiko_die "Unknown source: $keiko_source (supported: github, newrankcn)"
elif [[ -n $keiko_registry_arg ]]; then
  keiko_registry=$(keiko_resolve_preset "$keiko_registry_arg") || keiko_registry=$keiko_registry_arg
elif [[ -n ${KEIKO_REGISTRY:-} ]]; then
  keiko_registry=$(keiko_resolve_preset "$KEIKO_REGISTRY") || keiko_registry=$KEIKO_REGISTRY
elif [[ -n ${KEIKO_SOURCE:-} ]]; then
  keiko_registry=$(keiko_resolve_preset "$KEIKO_SOURCE") || keiko_die "Unknown KEIKO_SOURCE: $KEIKO_SOURCE (supported: github, newrankcn)"
else
  keiko_registry=$(keiko_resolve_preset "$keiko_default_source") || keiko_die "Unknown default source: $keiko_default_source"
fi
keiko_registry=${keiko_registry%/}/
keiko_parent=$(dirname -- "$keiko_install_dir")
if [[ -d $keiko_parent && -w $keiko_parent && ! -L $keiko_parent ]]; then
  keiko_work=$(mktemp -d "$keiko_parent/.keiko-service-install.XXXXXXXX")
else
  keiko_work=$(mktemp -d "${TMPDIR:-/tmp}/keiko-service-install.XXXXXXXX")
fi
chmod 700 "$keiko_work"
keiko_work=$(cd -- "$keiko_work" && pwd -P)
keiko_validate_url() {
  [[ $1 == https://* && $1 != *[[:space:][:cntrl:]]* && $1 != *'#'* && $1 != *'\'* && $1 != *'"'* ]] || keiko_die 'Only HTTPS downloads without credentials or whitespace are supported'
  local path_only=${1%%\?*}
  local authority=${path_only#https://}; authority=${authority%%/*}
  [[ -n $authority && $authority != *@* && $path_only != *'/../'* && $path_only != *'/./'* && $path_only != */.. && $path_only != */. ]] || keiko_die 'Invalid download URL'
  [[ ! $path_only =~ %[2][eE] ]] || keiko_die 'Encoded path traversal is unsupported'
}
keiko_is_github_releases() {
  [[ $1 =~ ^https://github\.com/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+/releases/$ ]] &&
    [[ $1 != *'/./'* && $1 != *'/../'* ]]
}
keiko_resolve_url() {
  local keiko_rel=$1
  if ! keiko_is_github_releases "$keiko_registry"; then
    printf '%s%s' "$keiko_registry" "$keiko_rel"
    return
  fi
  if [[ $keiko_rel == "$keiko_target/channels/$keiko_channel.json" ]]; then
    printf '%sdownload/channels/channel-%s-%s.json' "$keiko_registry" "$keiko_target" "$keiko_channel"
  elif [[ $keiko_rel == "$keiko_target/$keiko_version/manifest.json" ]]; then
    printf '%sdownload/v%s/manifest-%s.json' "$keiko_registry" "$keiko_version" "$keiko_target"
  elif [[ $keiko_rel == "$keiko_target/$keiko_version/"* ]]; then
    printf '%sdownload/v%s/%s' "$keiko_registry" "$keiko_version" "${keiko_rel##*/}"
  else
    keiko_die "Unsupported GitHub Releases object path: $keiko_rel"
  fi
}
keiko_validate_url "$keiko_registry"
[[ $keiko_registry != *'?'* ]] || keiko_die 'Download root must not contain a query string'
keiko_version_valid() {
  [[ ${#1} -le 256 && $1 =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$ ]] || keiko_die 'Expected a complete version without build metadata'
}

keiko_json() {
  awk -v want="$2" -v scalar="${3:-string}" '
    function fail() { bad=1; exit 1 }
    function ws() { while (substr(data,pos,1) ~ /[ \t\r\n]/ && pos<=length(data)) pos++ }
    function hex(s, i,v,n) { n=0; for(i=1;i<=length(s);i++){v=index("0123456789abcdef",tolower(substr(s,i,1)))-1;if(v<0)fail();n=n*16+v}return n }
    function utf8(n) {
      if(n<128)return sprintf("%c",n)
      if(n<2048)return sprintf("%c%c",192+int(n/64),128+n%64)
      if(n<65536)return sprintf("%c%c%c",224+int(n/4096),128+int(n/64)%64,128+n%64)
      return sprintf("%c%c%c%c",240+int(n/262144),128+int(n/4096)%64,128+int(n/64)%64,128+n%64)
    }
    function string( c,out,h,n,low) {
      if(substr(data,pos++,1)!="\"")fail()
      out=""
      while(pos<=length(data)) {
        c=substr(data,pos++,1)
        if(c=="\"")return out
        if(c ~ /[[:cntrl:]]/)fail()
        if(c=="\\") {
          c=substr(data,pos++,1)
          if(c=="\"" || c=="\\" || c=="/")out=out c
          else if(c=="b")out=out sprintf("%c",8)
          else if(c=="f")out=out sprintf("%c",12)
          else if(c=="n")out=out "\n"
          else if(c=="r")out=out "\r"
          else if(c=="t")out=out "\t"
          else if(c=="u") {
            h=substr(data,pos,4);if(length(h)!=4)fail();n=hex(h);pos+=4
            if(n>=55296 && n<=56319) {
              if(substr(data,pos,2)!="\\u")fail();pos+=2;h=substr(data,pos,4);if(length(h)!=4)fail();low=hex(h);pos+=4
              if(low<56320 || low>57343)fail();n=65536+(n-55296)*1024+low-56320
            } else if(n>=56320 && n<=57343)fail()
            if(n==0)fail();out=out utf8(n)
          }
          else fail()
        } else out=out c
      }
      fail()
    }
    function pointer(k) { gsub(/~/,"~0",k);gsub(/\//,"~1",k);return k }
    function value(p, c,k,v,id,n,t,kind) {
      ws();c=substr(data,pos,1)
      if(c=="{") {
        pos++;ws();id=++objects
        if(substr(data,pos,1)=="}"){pos++;return}
        while(1) {
          k=string();if((id SUBSEP k) in keys)fail();keys[id SUBSEP k]=1
          ws();if(substr(data,pos++,1)!=":")fail()
          value(p "/" pointer(k));ws();c=substr(data,pos++,1)
          if(c=="}")return
          if(c!=",")fail();ws()
        }
      }
      if(c=="[") {
        pos++;ws();n=0
        if(substr(data,pos,1)=="]"){pos++;return}
        while(1){value(p "/" n++);ws();c=substr(data,pos++,1);if(c=="]")return;if(c!=",")fail()}
      }
      kind="other"
      if(c=="\""){v=string();kind="string"}
      else if(substr(data,pos,4)=="true"){v="true";pos+=4}
      else if(substr(data,pos,5)=="false"){v="false";pos+=5}
      else if(substr(data,pos,4)=="null"){v="null";pos+=4}
      else {
        t=substr(data,pos)
        if(!match(t,/^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?/))fail()
        v=substr(t,1,RLENGTH);pos+=RLENGTH
      }
      if(p==want){if(found++ || (scalar=="string" && kind!="string"))fail();result=v}
    }
    { data=data $0 "\n" }
    END { if(bad)exit 1;pos=1;value("");ws();if(pos<=length(data))exit 1;if(!found)exit 2;printf "%s",result }
  ' "$1"
}

# 仅显式 Keiko HTTP 凭据可用于下载根内的请求，不读取 npm 配置或向其他地址转发认证。
keiko_auth() {
  local keiko_url=$1
  if [[ -n ${KEIKO_REGISTRY_AUTH:-} && $keiko_url == "$keiko_registry"* ]]; then
    printf '%s' "$KEIKO_REGISTRY_AUTH"; return
  fi
  return 0
}

# curl 的认证通过私有临时配置传入，避免出现在进程参数；每次重定向重新匹配凭据。
keiko_download() {
  local keiko_url=$1 keiko_output=$2 keiko_auth_value keiko_status keiko_location keiko_origin keiko_redirect
  for keiko_redirect in 0 1 2 3 4 5; do
    keiko_validate_url "$keiko_url"
    keiko_auth_value=$(keiko_auth "$keiko_url")
    [[ $keiko_auth_value != *[[:cntrl:]]* ]] || keiko_die 'Registry authentication contains control characters'
    {
      printf 'url = "%s"\n' "${keiko_url//\"/\\\"}"
      if [[ -n $keiko_auth_value ]]; then
        [[ $keiko_auth_value =~ ^(Bearer|Basic)\ [^[:space:][:cntrl:]]+$ ]] || keiko_die 'Invalid registry Authorization value'
        keiko_auth_value=${keiko_auth_value//\\/\\\\}; keiko_auth_value=${keiko_auth_value//\"/\\\"}
        printf 'header = "Authorization: %s"\n' "$keiko_auth_value"
      fi
    } > "$keiko_work/curl.conf"
    chmod 600 "$keiko_work/curl.conf"
    keiko_status=$(curl --disable --silent --show-error --proto '=https' --connect-timeout 20 --speed-limit 1024 --speed-time 30 --max-time 1800 --max-filesize "${keiko_download_limit:-536870912}" \
      --config "$keiko_work/curl.conf" --dump-header "$keiko_work/headers" --output "$keiko_output" --write-out '%{http_code}') || keiko_die 'Download failed or timed out'
    case $keiko_status in
      200) return ;;
      301|302|303|307|308)
        keiko_location=$(awk 'tolower($1)=="location:"{sub(/^[^:]*:[ \t]*/,"");sub(/\r$/,"");location=$0}END{print location}' "$keiko_work/headers")
        [[ -n $keiko_location ]] || keiko_die 'Redirect has no destination'
        keiko_origin=${keiko_url#https://}; keiko_origin="https://${keiko_origin%%/*}"
        case $keiko_location in
          https://*) keiko_url=$keiko_location ;;
          //*) keiko_url="https:$keiko_location" ;;
          /*) keiko_url="$keiko_origin$keiko_location" ;;
          *:*) keiko_die 'Redirect must use HTTPS' ;;
          *) keiko_url="${keiko_url%/*}/$keiko_location" ;;
        esac ;;
      *) keiko_die "Download source returned HTTP $keiko_status; check source access permissions and availability of the selected release files" ;;
    esac
  done
  keiko_die 'Too many download redirects'
}


# 渠道只用于发现一次；后续完全固定 manifest 路径与摘要。
keiko_download_limit=16777216
keiko_manifest_digest=
if [[ -z $keiko_version ]]; then
  keiko_download "$(keiko_resolve_url "${keiko_target}/channels/${keiko_channel}.json")" "$keiko_work/channel.json"
  [[ $(keiko_json "$keiko_work/channel.json" /schemaVersion scalar) == 2 &&
     $(keiko_json "$keiko_work/channel.json" /target) == "$keiko_target" && $(keiko_json "$keiko_work/channel.json" /channel) == "$keiko_channel" ]] || keiko_die 'Unknown channel format or target'
  keiko_version=$(keiko_json "$keiko_work/channel.json" /service/serviceVersion)
  keiko_manifest_digest=$(keiko_json "$keiko_work/channel.json" /service/manifest/sha256)
  [[ $keiko_manifest_digest =~ ^[a-f0-9]{64}$ ]] || keiko_die 'Invalid channel manifest digest'
  keiko_version_valid "$keiko_version"
  [[ $(keiko_json "$keiko_work/channel.json" /service/manifest/path) == "$keiko_target/$keiko_version/manifest.json" ]] || keiko_die 'Channel refers to an unexpected manifest'
fi
keiko_version_valid "$keiko_version"
keiko_manifest_path="$keiko_target/$keiko_version/manifest.json"
keiko_download "$(keiko_resolve_url "${keiko_manifest_path}")" "$keiko_work/manifest.json"
keiko_actual=$(openssl dgst -sha256 "$keiko_work/manifest.json"); keiko_actual=${keiko_actual##* }
[[ -z $keiko_manifest_digest || $keiko_manifest_digest == "$keiko_actual" ]] || keiko_die 'Manifest does not match the selected channel'
keiko_manifest_digest=$keiko_actual
[[ $(keiko_json "$keiko_work/manifest.json" /schemaVersion scalar) == 2 &&
   $(keiko_json "$keiko_work/manifest.json" /target) == "$keiko_target" && $(keiko_json "$keiko_work/manifest.json" /version) == "$keiko_version" &&
   $(keiko_json "$keiko_work/manifest.json" /service/schemaVersion scalar) == 1 && $(keiko_json "$keiko_work/manifest.json" /service/kind) == service &&
   $(keiko_json "$keiko_work/manifest.json" /service/target) == "$keiko_target" && $(keiko_json "$keiko_work/manifest.json" /service/serviceVersion) == "$keiko_version" &&
   $(keiko_json "$keiko_work/manifest.json" /service/controlProtocol/minimum scalar) == 1 && $(keiko_json "$keiko_work/manifest.json" /service/controlProtocol/maximum scalar) == 1 ]] || keiko_die 'Unknown manifest format, version, target or control protocol'
keiko_archive_path="$keiko_target/$keiko_version/keiko-$keiko_version-$keiko_target.tar.gz"
[[ $(keiko_json "$keiko_work/manifest.json" /service/artifacts/0/path) == "$keiko_archive_path" ]] || keiko_die 'Unexpected complete archive path'
keiko_archive_digest=$(keiko_json "$keiko_work/manifest.json" /service/artifacts/0/sha256)
keiko_archive_size=$(keiko_json "$keiko_work/manifest.json" /service/artifacts/0/size scalar)
[[ $keiko_archive_digest =~ ^[a-f0-9]{64}$ && $keiko_archive_size =~ ^[1-9][0-9]{0,9}$ && $keiko_archive_size -le 2147483648 ]] || keiko_die 'Invalid archive identity'
keiko_download_limit=$keiko_archive_size
echo "Keiko: downloading $keiko_version ($keiko_target)..." >&2
keiko_download "$(keiko_resolve_url "${keiko_archive_path}")" "$keiko_work/service.tar.gz"
[[ $(wc -c < "$keiko_work/service.tar.gz" | tr -d ' ') == "$keiko_archive_size" ]] || keiko_die 'Archive size mismatch'
keiko_actual=$(openssl dgst -sha256 "$keiko_work/service.tar.gz"); keiko_actual=${keiko_actual##* }
[[ $keiko_actual == "$keiko_archive_digest" ]] || keiko_die 'Archive digest mismatch'
echo "Keiko: extracting verified archive..." >&2
tar -tf "$keiko_work/service.tar.gz" > "$keiko_work/entries"
awk '
  {p=$0;sub(/^\.\//,"",p);sub(/\/$/,"",p);if(p==""||p==".")next
   if(p ~ /^\// || p ~ /[\\:%<>"|?*]/ || p ~ /[[:cntrl:]]/)exit 1
   n=split(p,a,"/");for(i=1;i<=n;i++)if(a[i]==""||a[i]=="."||a[i]==".."||a[i] ~ /[. ]$/)exit 1
   if(seen[tolower(p)]++ || ++count>100000)exit 1}
' "$keiko_work/entries" || keiko_die 'Unsafe or duplicate archive paths'
tar -tvf "$keiko_work/service.tar.gz" > "$keiko_work/types"
awk 'substr($0,1,1)!="-" && substr($0,1,1)!="d"{exit 1}' "$keiko_work/types" || keiko_die 'Archive contains links or special files'
mkdir "$keiko_work/payload"
tar -xpf "$keiko_work/service.tar.gz" -C "$keiko_work/payload" --no-same-owner
# 单原始归档 SHA-256 已在上方通过系统 openssl 校验；此处由随附 Node 仅核对清单身份与核心入口，不再逐文件全树重算哈希。
[[ -f "$keiko_work/payload/runtime/bin/node" && ! -L "$keiko_work/payload/runtime/bin/node" ]] || keiko_die 'Bundled Node is missing'
"$keiko_work/payload/runtime/bin/node" --input-type=commonjs - "$keiko_work" "$keiko_registry" "$keiko_channel" "$keiko_manifest_path" "$keiko_manifest_digest" <<'NODE'
const fs=require('node:fs'),path=require('node:path');
const [work,source,channel,manifestPath,manifestSha256]=process.argv.slice(2);
const root=path.join(work,'payload');
const index=JSON.parse(fs.readFileSync(path.join(work,'manifest.json'),'utf8'));
const manifest=index.service;
const description=path.join(root,'keiko-service.json');
const descriptionStat=fs.lstatSync(description);
if(!descriptionStat.isFile()||descriptionStat.size>16*1024*1024)throw new Error('Invalid bundle description');
const bundle=JSON.parse(fs.readFileSync(description,'utf8'));
const fail=m=>{throw new Error(m)};
if(bundle.schemaVersion!==1||bundle.kind!=='service'||bundle.node?.path!=='runtime/bin/node'||bundle.cli!=='app/dist/cli.js')fail('Invalid bundle identity');
if(bundle.target!==`${process.platform}-${process.arch}`||bundle.node.version!==process.versions.node)fail('Bundled Node target mismatch');
for(const key of ['serviceVersion','target','sourceSha256','businessSha256','dependencySnapshotSha256'])if(bundle[key]!==manifest[key])fail('Bundle identity mismatch');
if(!Array.isArray(bundle.files)||!bundle.files.length||bundle.files.length>100000)fail('Invalid inventory');
if(bundle.ripgrep?.path!=='app/native-tools/ripgrep/rg')fail('Invalid bundled rg entry');
for(const rel of ['runtime/bin/node','app/dist/cli.js',bundle.ripgrep.path,'dependency-snapshot.json']){
 const stat=fs.lstatSync(path.join(root,rel));
 if(!stat.isFile()||stat.isSymbolicLink())fail('Missing core bundle resource: '+rel);
}
fs.writeFileSync(path.join(work,'selection.json'),JSON.stringify({source,channel,manifest,manifestPath,manifestSha256}),{mode:384,flag:'wx'});
NODE
keiko_args=(__install-service --selection-file "$keiko_work/selection.json" --install-dir "$keiko_install_dir" --bin-dir "$keiko_bin_dir")
[[ $keiko_cli_only == 0 ]] || keiko_args+=(--cli-only)
[[ -z $keiko_data_root ]] || keiko_args+=(--data-root "$keiko_data_root")
[[ -z $keiko_scope ]] || keiko_args+=(--scope "$keiko_scope")
"$keiko_work/payload/runtime/bin/node" "$keiko_work/payload/app/dist/cli.js" "${keiko_args[@]}"
# 配置仅引用确定的命令目录，不执行用户 profile；不修改 PATH 的显式选项仍有效。
keiko_profile_has_path() {
  [[ -f $1 ]] || return 1
  awk -v check_local_bin="$2" '
    /^# Keiko service command path v1$/ { found=1; exit 0 }
    check_local_bin == "1" && !/^[ \t]*#/ && /PATH=.*\.local\/bin/ { found=1; exit 0 }
    END { exit !found }
  ' "$1"
}
if [[ $keiko_modify_path == 1 && :${PATH:-}: != *:"$keiko_bin_dir":* ]]; then
  keiko_quoted=${keiko_bin_dir//\'/\'\\\'\'}
  keiko_check_local_bin=0
  [[ $keiko_bin_dir != "$HOME/.local/bin" ]] || keiko_check_local_bin=1
  keiko_shell=${SHELL:-}
  keiko_profiles=()
  case ${keiko_shell##*/} in
    bash)
      keiko_profiles=("$HOME/.bashrc" "$HOME/.profile")
      for keiko_login_profile in "$HOME/.bash_profile" "$HOME/.bash_login"; do
        [[ ! -f $keiko_login_profile || -L $keiko_login_profile ]] || keiko_profiles+=("$keiko_login_profile")
      done ;;
    zsh) keiko_profiles=("${ZDOTDIR:-$HOME}/.zshrc" "${ZDOTDIR:-$HOME}/.zprofile") ;;
  esac
  if [[ ${#keiko_profiles[@]} -gt 0 ]]; then
    for keiko_profile in "${keiko_profiles[@]}"; do
      [[ ! -L $keiko_profile ]] || keiko_die 'Refusing to modify a linked shell profile'
      if ! keiko_profile_has_path "$keiko_profile" "$keiko_check_local_bin"; then
        printf '\n# Keiko service command path v1\ncase ":$PATH:" in *:\047%s\047:*) ;; *) export PATH=\047%s\047:"$PATH" ;; esac\n' "$keiko_quoted" "$keiko_quoted" >> "$keiko_profile"
      fi
    done
  fi
fi
if [[ :${PATH:-}: == *:"$keiko_bin_dir":* ]]; then
  printf 'Keiko command: %s/keiko\n' "$keiko_bin_dir"
else
  printf 'Keiko command: %s/keiko\nOpen a new terminal or prepend this directory to PATH.\n' "$keiko_bin_dir"
fi
