#!/usr/bin/env bash
# 安装完整预编译 CLI 并自动装配 Gateway；仅安装命令可显式使用 --cli-only。
set -euo pipefail
set -f

# sudo 安装仍归原登录账号，避免把默认目录切到 /root；系统服务由 CLI 按需单独提权。
if [[ $EUID == 0 && -n ${SUDO_USER:-} && ${SUDO_USER:-} != root && ${SUDO_UID:-0} != 0 ]]; then
  keiko_script_source=${BASH_SOURCE[0]:-}
  if [[ -z $keiko_script_source || ! -f $keiko_script_source ]]; then
    echo 'Keiko: run this installer as the original account without sudo.' >&2
    exit 1
  fi
  [[ $keiko_script_source == /* ]] || keiko_script_source="$PWD/$keiko_script_source"
  echo "Keiko: installing as $SUDO_USER; administrator privileges are requested only when needed." >&2
  exec sudo -H -u "$SUDO_USER" -- bash "$keiko_script_source" "$@"
fi

export LC_ALL=C
keiko_registry=${KEIKO_REGISTRY:-}
keiko_channel=stable
keiko_version=
keiko_install_dir=
keiko_bin_dir=
keiko_modify_path=1
keiko_cli_only=0
keiko_data_root=
keiko_run_as_user=
keiko_work=
keiko_channel_explicit=0

keiko_die() { echo "Keiko: $*" >&2; exit 1; }
keiko_cleanup() { if [[ -n $keiko_work ]]; then rm -rf -- "$keiko_work"; fi; }
trap keiko_cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

while [[ $# -gt 0 ]]; do
  case $1 in
    --help|-h)
      cat <<'HELP'
Usage: bash install.sh [--version <version>] [--channel <tag>] [--registry <https-url>]
                       [--install-dir <path>] [--bin-dir <path>] [--no-modify-path]
                       [--data-root <path>] [--run-as-user <user>] [--cli-only]
Installs the CLI and starts Gateway. Linux requests sudo only when needed.
Default source: none (legacy SEA installer requires --registry <https-url> or KEIKO_REGISTRY; for new full-bundle installs use scripts/distribution/install.sh)
Authentication: NPM_CONFIG_USERCONFIG or ~/.npmrc; optional KEIKO_REGISTRY_AUTH.
HELP
      exit 0 ;;
    --no-modify-path) keiko_modify_path=0; shift ;;
    --cli-only) keiko_cli_only=1; shift ;;
    --version|--channel|--registry|--install-dir|--bin-dir|--data-root|--run-as-user)
      [[ $# -ge 2 && -n $2 && $2 != --* ]] || keiko_die "$1 requires a value"
      case $1 in
        --version) keiko_version=$2 ;;
        --channel) keiko_channel=$2; keiko_channel_explicit=1 ;;
        --registry) keiko_registry=$2 ;;
        --install-dir) keiko_install_dir=$2 ;;
        --bin-dir) keiko_bin_dir=$2 ;;
        --data-root) keiko_data_root=$2 ;;
        --run-as-user) keiko_run_as_user=$2 ;;
      esac
      shift 2 ;;
    *) keiko_die "Unknown option: $1" ;;
  esac
done
[[ -n $keiko_registry ]] || keiko_die 'Legacy SEA installer requires --registry <https-url> or KEIKO_REGISTRY (for new installs use scripts/distribution/install.sh)'
for keiko_tool in curl tar awk openssl uname mktemp; do
  command -v "$keiko_tool" >/dev/null 2>&1 || keiko_die "Required system tool is missing: $keiko_tool"
done

# 严格读取 JSON Pointer 指定的字符串；同时检查完整 JSON，不依赖 jq、Python 或外部 Node。
keiko_json() {
  awk -v want="$2" '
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
      if(p==want){if(found++ || kind!="string")fail();result=v}
    }
    { data=data $0 "\n" }
    END { if(bad)exit 1;pos=1;value("");ws();if(pos<=length(data))exit 1;if(!found)exit 2;printf "%s",result }
  ' "$1"
}

keiko_validate_url() {
  [[ $1 == https://* && $1 != *[[:space:][:cntrl:]]* && $1 != *'#'* && $1 != *'\'* && $1 != *'"'* ]] || keiko_die 'Downloads require an HTTPS URL without credentials or whitespace'
  local keiko_authority=${1#https://}
  keiko_authority=${keiko_authority%%/*}
  [[ -n $keiko_authority && $keiko_authority != *'@'* && $1 != *'/../'* && $1 != *'/./'* && $1 != */.. && $1 != */. ]] || keiko_die 'Invalid download URL'
  [[ ! $1 =~ %[2][eE] ]] || keiko_die 'Encoded path traversal is unsupported'
}
keiko_registry=${keiko_registry%/}/
keiko_validate_url "$keiko_registry"
[[ $keiko_registry != *'?'* ]] || keiko_die 'Registry must not contain a query string'
[[ $keiko_channel =~ ^[A-Za-z][A-Za-z0-9._-]{0,127}$ ]] || keiko_die 'Invalid channel'
[[ $keiko_channel != latest ]] || keiko_channel=stable
keiko_validate_version() {
  [[ ${#1} -le 256 && $1 =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$ ]] || keiko_die 'Specify a complete SemVer without build metadata'
  local keiko_part
  local keiko_parts=()
  if [[ $1 == *-* ]]; then
    IFS=. read -r -a keiko_parts <<< "${1#*-}"
    for keiko_part in "${keiko_parts[@]}"; do
      if [[ $keiko_part =~ ^[0-9]+$ && ${#keiko_part} -gt 1 && $keiko_part == 0* ]]; then keiko_die 'Numeric prerelease identifiers must not have leading zeros'; fi
    done
  fi
}
if [[ -n $keiko_version ]]; then
  keiko_validate_version "$keiko_version"
  if [[ $keiko_channel_explicit == 0 && $keiko_version == *-* ]]; then
    keiko_channel=${keiko_version#*-}; keiko_channel=${keiko_channel%%.*}
    [[ ! $keiko_channel =~ ^[0-9]+$ ]] || keiko_channel=next
  fi
fi

case $(uname -s) in
  Darwin)
    keiko_platform=darwin
    [[ -n $keiko_install_dir ]] || keiko_install_dir="$HOME/Library/Application Support/keiko"
    keiko_arch=$(uname -m)
    # Rosetta 终端也选择本机 ARM64 产物，而不是沿用 Shell 的模拟架构。
    if [[ $keiko_arch == x86_64 ]] && [[ $(sysctl -in hw.optional.arm64 2>/dev/null || true) == 1 ]]; then keiko_arch=arm64; fi ;;
  Linux)
    keiko_platform=linux
    command -v getconf >/dev/null 2>&1 && getconf GNU_LIBC_VERSION >/dev/null 2>&1 || keiko_die 'Only glibc Linux is supported'
    [[ -n $keiko_install_dir ]] || keiko_install_dir="$HOME/.local/share/keiko"
    keiko_arch=$(uname -m) ;;
  *) keiko_die 'This script supports macOS and glibc Linux; use install.ps1 on Windows' ;;
esac
case $keiko_arch in x86_64|amd64) keiko_arch=x64 ;; arm64|aarch64) keiko_arch=arm64 ;; *) keiko_die 'Only x64 and arm64 are supported' ;; esac
[[ -n $keiko_bin_dir ]] || keiko_bin_dir="$HOME/.local/bin"
[[ $keiko_install_dir == /* ]] || keiko_install_dir="$PWD/$keiko_install_dir"
[[ $keiko_bin_dir == /* ]] || keiko_bin_dir="$PWD/$keiko_bin_dir"
keiko_existing=$(command -v keiko 2>/dev/null || true)
if [[ -n $keiko_existing ]]; then
  [[ $(type -t keiko) == file &&
    ( $keiko_existing == "$keiko_bin_dir/keiko" || ( -L $keiko_existing && $(readlink "$keiko_existing") == "$keiko_bin_dir/keiko" ) ) &&
    ( -f "$keiko_install_dir/installation.json" || -f "$keiko_install_dir/installation-pending.json" ) ]] ||
    keiko_die "Another keiko command exists; remove it or resolve PATH first: $keiko_existing"
fi
keiko_work=$(mktemp -d "${TMPDIR:-/tmp}/keiko-install.XXXXXXXX")
chmod 700 "$keiko_work"

# 仅展开选中认证范围里的 ${ENV}；不执行 npmrc 内容，不将认证写入持久安装记录。
keiko_auth() {
  local keiko_url=$1 keiko_config=${NPM_CONFIG_USERCONFIG:-${npm_config_userconfig:-$HOME/.npmrc}}
  if [[ -n ${KEIKO_REGISTRY_AUTH:-} && $keiko_url == "$keiko_registry"* ]]; then
    printf '%s' "$KEIKO_REGISTRY_AUTH"; return
  fi
  [[ -f $keiko_config ]] || return 0
  local keiko_pair keiko_kind keiko_secret keiko_username keiko_password
  keiko_pair=$(awk -v target="//${keiko_url#https://}" '
    function trim(s){sub(/^[ \t]+/,"",s);sub(/[ \t\r]+$/,"",s);return s}
    function expand(s,token,name,out){out="";while(match(s,/\$\{[A-Za-z_][A-Za-z0-9_]*\}/)){token=substr(s,RSTART,RLENGTH);name=substr(token,3,length(token)-3);if(!(name in ENVIRON))exit 1;out=out substr(s,1,RSTART-1) ENVIRON[name];s=substr(s,RSTART+RLENGTH)}return out s}
    {
      eq=index($0,"=");if(!eq)next
      key=trim(substr($0,1,eq-1));v=trim(substr($0,eq+1))
      if(key !~ /^\/\//)next
      colon=0;for(i=length(key);i>0;i--)if(substr(key,i,1)==":"){colon=i;break}
      if(!colon)next
      realm=substr(key,1,colon-1);name=substr(key,colon+1)
      if(name !~ /^(_authToken|_auth|username|_password)$/)next
      if(substr(realm,length(realm),1)!="/")realm=realm "/"
      if(index(target,realm)!=1)next
      values[realm SUBSEP name]=v
      if(length(realm)>length(best))best=realm
    }
    END {
      if(!length(best))exit
      split("_authToken _auth username _password",names," ")
      for(i=1;i<=4;i++){v=values[best SUBSEP names[i]];if(v ~ /^".*"$/ || v ~ /^\047.*\047$/)v=substr(v,2,length(v)-2);v=expand(v);if(v ~ /[[:cntrl:]]/)exit 1;out[names[i]]=v}
      if(length(out["_authToken"]))print "Bearer\t" out["_authToken"]
      else if(length(out["_auth"]))print "Basic\t" out["_auth"]
      else if(length(out["username"]) && ((best SUBSEP "_password") in values))print "Password\t" out["username"] "\t" out["_password"]
      else exit 1
    }
  ' "$keiko_config") || keiko_die 'Matching npm authentication is invalid or references an unset environment variable'
  [[ -n $keiko_pair ]] || return 0
  IFS=$'\t' read -r keiko_kind keiko_secret keiko_password <<< "$keiko_pair"
  if [[ $keiko_kind == Password ]]; then
    keiko_username=$keiko_secret
    [[ $keiko_username != *:* ]] || keiko_die 'Invalid npm authentication username'
    keiko_check_base64 "$keiko_password"
    local keiko_encoded_password=$keiko_password
    keiko_password=$(printf '%s\n' "$keiko_password" | openssl base64 -d -A) || keiko_die 'Invalid npm password encoding'
    [[ $keiko_password != *[[:cntrl:]]* ]] || keiko_die 'Invalid npm authentication password'
    [[ $(printf '%s' "$keiko_password" | openssl base64 -A) == "$keiko_encoded_password" ]] || keiko_die 'Invalid npm password encoding'
    keiko_secret=$(printf '%s:%s' "$keiko_username" "$keiko_password" | openssl base64 -A)
    keiko_kind=Basic
  fi
  [[ $keiko_kind != Basic ]] || keiko_check_base64 "$keiko_secret"
  printf '%s %s' "$keiko_kind" "$keiko_secret"
}

keiko_check_base64() {
  [[ $1 =~ ^([A-Za-z0-9+/]{4})*([A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$ ]] || keiko_die 'Invalid npm Basic authentication encoding'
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
    keiko_status=$(curl --disable --silent --show-error --proto '=https' --connect-timeout 20 --max-time 120 --max-filesize 536870912 \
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
      *) keiko_die "Registry returned HTTP $keiko_status; check the registry, channel and user .npmrc" ;;
    esac
  done
  keiko_die 'Too many download redirects'
}

# 在解包之前检查路径与条目类型，防止越界写入和通过链接绕过临时目录。
keiko_check_archive() {
  local keiko_archive=$1 keiko_prefix=${2:-}
  tar -tf "$keiko_archive" > "$keiko_work/entries" || keiko_die 'Cannot read archive'
  awk -v prefix="$keiko_prefix" -v fold="$keiko_platform" '
    {p=$0;sub(/^\.\//,"",p);sub(/\/$/,"",p);if(p==""||p==".")next
     if(p ~ /^[\/]/ || p ~ /[\\:]/ || p ~ /[[:cntrl:]]/ || (prefix!="" && p!=prefix && index(p,prefix "/")!=1))exit 1
     n=split(p,a,"/");for(i=1;i<=n;i++)if(a[i]==""||a[i]=="."||a[i]=="..")exit 1
     key=(fold=="darwin" ? tolower(p) : p);if(seen[key]++)exit 1}
  ' "$keiko_work/entries" || keiko_die 'Archive contains unsafe or duplicate paths'
  tar -tvf "$keiko_archive" > "$keiko_work/types" || keiko_die 'Cannot inspect archive'
  awk 'substr($0,1,1)!="-" && substr($0,1,1)!="d"{exit 1}' "$keiko_work/types" || keiko_die 'Archive contains links or special files'
}

if [[ -z $keiko_version ]]; then
  keiko_tag=$keiko_channel; [[ $keiko_tag != stable ]] || keiko_tag=latest
  # 从完整包元数据读取通道，兼容不提供 /包名/通道 查询的 registry。
  keiko_download "${keiko_registry}keiko" "$keiko_work/version.json"
  [[ $(keiko_json "$keiko_work/version.json" /name) == keiko ]] || keiko_die 'Registry returned the wrong package'
  keiko_version=$(keiko_json "$keiko_work/version.json" "/dist-tags/$keiko_tag") || keiko_die 'Requested Keiko channel is unavailable'
fi
keiko_validate_version "$keiko_version"
keiko_package="@keiko/native-$keiko_platform-$keiko_arch"
# 平台包同样从 versions 中精确选取版本，下载地址与摘要必须来自同一条记录。
keiko_download "${keiko_registry}${keiko_package/\//%2F}" "$keiko_work/package.json"
keiko_manifest="/versions/$keiko_version"
[[ $(keiko_json "$keiko_work/package.json" /name) == "$keiko_package" &&
  $(keiko_json "$keiko_work/package.json" "$keiko_manifest/name") == "$keiko_package" &&
  $(keiko_json "$keiko_work/package.json" "$keiko_manifest/version") == "$keiko_version" ]] || keiko_die 'Platform package metadata does not match'
keiko_tarball=$(keiko_json "$keiko_work/package.json" "$keiko_manifest/dist/tarball") || keiko_die 'Platform package has no archive URL'
keiko_integrity=$(keiko_json "$keiko_work/package.json" "$keiko_manifest/dist/integrity" || true)
keiko_algorithm=
keiko_expected=
for keiko_algorithm_candidate in sha512 sha256; do
  for keiko_integrity_token in $keiko_integrity; do
    if [[ $keiko_integrity_token == "$keiko_algorithm_candidate-"* ]]; then
      keiko_algorithm=$keiko_algorithm_candidate; keiko_expected=${keiko_integrity_token#*-}; break
    fi
  done
  [[ -z $keiko_algorithm ]] || break
done
if [[ -z $keiko_algorithm ]]; then
  keiko_algorithm=sha1
  keiko_expected=$(keiko_json "$keiko_work/package.json" "$keiko_manifest/dist/shasum") || keiko_die 'Platform archive checksum is missing'
  [[ $keiko_expected =~ ^[a-fA-F0-9]{40}$ ]] || keiko_die 'Invalid platform archive checksum'
  keiko_expected=$(printf '%s' "$keiko_expected" | tr 'A-F' 'a-f')
else
  [[ $keiko_expected =~ ^[A-Za-z0-9+/]+={0,2}$ ]] || keiko_die 'Invalid platform archive checksum'
fi
echo "Keiko: preparing $keiko_version ($keiko_platform-$keiko_arch)" >&2
keiko_download "$keiko_tarball" "$keiko_work/package.tgz"
if [[ $keiko_algorithm == sha1 ]]; then
  keiko_actual=$(openssl dgst -sha1 "$keiko_work/package.tgz"); keiko_actual=${keiko_actual##* }
else
  keiko_actual=$(openssl dgst "-$keiko_algorithm" -binary "$keiko_work/package.tgz" | openssl base64 -A)
fi
[[ $keiko_actual == "$keiko_expected" ]] || keiko_die 'Platform archive checksum mismatch'
keiko_check_archive "$keiko_work/package.tgz" package
mkdir "$keiko_work/outer"
tar -xf "$keiko_work/package.tgz" -C "$keiko_work/outer"
keiko_distribution="$keiko_work/outer/package/artifact/distribution.json"
[[ $(keiko_json "$keiko_work/outer/package/package.json" /name) == "$keiko_package" &&
   $(keiko_json "$keiko_work/outer/package/package.json" /version) == "$keiko_version" &&
   $(keiko_json "$keiko_distribution" /version) == "$keiko_version" &&
   $(keiko_json "$keiko_distribution" /platform) == "$keiko_platform" &&
   $(keiko_json "$keiko_distribution" /arch) == "$keiko_arch" ]] || keiko_die 'Extracted package target does not match'
keiko_payload="$keiko_work/outer/package/artifact/payload.tar.gz"
keiko_expected=$(keiko_json "$keiko_distribution" /archiveSha256) || keiko_die 'Payload checksum is missing'
[[ $keiko_expected =~ ^[a-f0-9]{64}$ ]] || keiko_die 'Invalid payload checksum'
keiko_actual=$(openssl dgst -sha256 "$keiko_payload"); keiko_actual=${keiko_actual##* }
[[ $keiko_actual == "$keiko_expected" ]] || keiko_die 'Payload checksum mismatch'
keiko_check_archive "$keiko_payload"
mkdir "$keiko_work/payload"
tar -xf "$keiko_payload" -C "$keiko_work/payload"
[[ $(keiko_json "$keiko_work/payload/native-manifest.json" /digest) == "$(keiko_json "$keiko_distribution" /digest)" &&
   $(keiko_json "$keiko_work/payload/native-manifest.json" /version) == "$keiko_version" ]] || keiko_die 'Native manifest does not match the distribution'
keiko_executable="$keiko_work/payload/keiko"
[[ $keiko_platform != darwin ]] || keiko_executable="$keiko_work/payload/keiko.app/Contents/MacOS/keiko"
keiko_args=(__install-cli --install-dir "$keiko_install_dir" --bin-dir "$keiko_bin_dir" --channel "$keiko_channel" --registry "$keiko_registry" --json)
[[ $keiko_modify_path == 1 ]] || keiko_args+=(--no-modify-path)
[[ $keiko_cli_only == 0 ]] || keiko_args+=(--cli-only)
[[ -z $keiko_data_root ]] || keiko_args+=(--data-root "$keiko_data_root")
[[ -z $keiko_run_as_user ]] || keiko_args+=(--run-as-user "$keiko_run_as_user")
"$keiko_executable" "${keiko_args[@]}" > "$keiko_work/result.json" || { cat "$keiko_work/result.json" >&2; keiko_die 'Installation failed'; }
echo "Keiko $keiko_version installed. Command: $keiko_bin_dir/keiko"
if [[ $keiko_cli_only == 0 ]]; then
  keiko_state=$(keiko_json "$keiko_work/result.json" /gateway/state || true)
  keiko_address=$(keiko_json "$keiko_work/result.json" /gateway/url || true)
  echo "Gateway: $keiko_state"
  [[ -z $keiko_address ]] || echo "Local access: $keiko_address"
fi
if ! command -v keiko >/dev/null 2>&1; then echo 'Open a new terminal to use keiko; the command path has been configured.'; fi
