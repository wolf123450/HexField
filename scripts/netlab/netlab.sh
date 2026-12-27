#!/usr/bin/env bash
# HexField NAT lab — simulated networks built from Linux network namespaces.
#
# Topology (all addresses are private/documentation ranges; nothing leaves the host):
#
#   hf-peerA 10.0.1.2 ── 10.0.1.1 hf-natA 198.51.100.2 ─┐
#                                                        ├─ hf-pub bridge 198.51.100.1
#   hf-peerB 10.0.2.2 ── 10.0.2.1 hf-natB 198.51.100.3 ─┘   (the "internet"; runs coturn,
#                                                             and hexfield-server for `rdv` cases)
#
# The internet is one bridged subnet on purpose: coturn binds each relay socket
# to the interface of its relay IP, so with a routed, multi-interface "internet"
# it cannot relay between the two sides ("udp send: Network is unreachable").
#
# hf-pub also has a default route into a dummy interface, like a real server
# has a default route to the internet. Without it, coturn's first send to a
# peer's private host candidate (10.0.x.x) fails with "udp send: Network is
# unreachable", and coturn then stops forwarding anything for that allocation,
# which breaks ICE whenever host candidates are signalled next to relay ones
# (plan step 3b). The optional `noroute` case column recreates that server.
#
# peerA runs the probe as HOST (the server owner who made the invite);
# peerB runs it as JOINER. NAT types per router:
#   cone       MASQUERADE — port-preserving, endpoint-independent mapping,
#              conntrack filtering (≈ port-restricted cone; typical home router)
#   symmetric  MASQUERADE --random-fully — new external port per destination
#              (≈ symmetric NAT / many CGNATs and corporate firewalls)
#   udpblock   cone, but the firewall drops all UDP from the LAN (step 5)
#   webonly    cone, but only TCP 443 gets out, plus the lab's hexfield-server
#              port, which stands in for a server behind wss://…:443
#              (≈ strict corporate / guest Wi-Fi)
#   double     cone behind a second cone NAT (hf-ispA/hf-ispB, 100.64.x.0/24
#              between the two): a router plugged into the provider's router, or
#              a port-preserving CGNAT
# Any type except `double` can end in +v6 or +v6open, which adds IPv6 next to IPv4
# (peerA 2001:db8:1::2, peerB 2001:db8:2::2, no NAT):
#   +v6        the router's firewall only lets replies in (the usual default)
#   +v6open    it also lets the host's signal port in
# --forward-host adds a TCP port forward on natA to the host's signal port,
# standing in for a successful UPnP mapping or a manual port forward.
#
# Usage (needs root, iproute2, iptables, coturn):
#   netlab.sh up [--nat-a <type>] [--nat-b <type>] [--forward-host] [--netem "<args>"] [--no-pub-route]
#   netlab.sh down
#   netlab.sh case <name> <nat-a> <nat-b> <forward:yes|no> <ice:stun|turn|relay|turn-tcp|turns> <netem|-> <expect:pass|fail|any> [type:lan|direct|relay|-] [route|noroute] [signal:lan|rdv|manual] [event:flap|rebind|host-restart|voice:<loss%>:<jitter ms>:<rtt ms>:<silence ms>[:<freeze ms>]|-]
#   netlab.sh matrix            # run the built-in case list, compare against expectations
#
# Signal column (how the joiner reaches the host for signaling):
#   lan     dial the invite endpoint directly (default; JoinView's first step)
#   rdv     hexfield-server runs on the "internet"; both sides sign in to it, and the
#           joiner falls back to it after the direct dial fails (plan step 1)
#   manual  no server: offer/answer codes passed through files (plan step 1b)
#
# Env: PROBE=path to hexfield-netprobe (default src-tauri/target/debug/hexfield-netprobe)
#      SERVER=path to hexfield-server for `rdv` cases (default server/target/debug/hexfield-server)
#      OUT=directory for logs and results (default /tmp/netlab)
#      COTURN_ARGS=extra turnserver flags (e.g. --verbose)
#      PROBE_ARGS=extra flags for both probes (e.g. "--no-relay-retry --trace-deps",
#                 or "--pings 200 --ping-timeout-secs 120" for a longer echo stage)
#      JOINER_ENV=extra environment for the joiner probe only (e.g. an LD_PRELOAD
#                 libfaketime setup to step its wall clock; see README)
#      PCAP=1 captures the "internet" bridge to $OUT/<case>.pcap (needs tcpdump)
#      RECOVERY_SECS=joiner run time for event rows (default 60); the event is
#                 injected EVENT_AT seconds after the joiner starts (default 15)
#
# Event rows (plan step 4) run the joiner in long-run mode (--duration) and
# inject a network change mid-session; they pass when echoes flow again by the
# end of the run:
#   flap          peerB's eth0 goes down for FLAP_SECS (default 5), then up
#                 (the default route is restored, as DHCP would)
#   rebind        natA forgets its UDP mappings (a NAT timeout or reboot): with
#                 a 1 s UDP timeout, UDP is dropped before conntrack for 3 s, so
#                 every mapping expires and the next packet gets a new one (a
#                 new port on a symmetric NAT, which also orphans the host's TURN
#                 allocation). TCP (the signal connection) is untouched. The
#                 plan's `conntrack -F` would need the conntrack tool and also
#                 flushes the TCP entries
#   host-restart  the host probe is killed and relaunched 3 s later
#
# Voice rows (plan step 6b) put `voice:<loss%>:<jitter ms>:<rtt ms>:<silence ms>`
# in the event column: after the echoes both sides send synthetic Opus for
# VOICE_SECS (default 30), and the row fails when either direction exceeds a limit
# (silence: holes a listener would hear, in total). A fifth value adds synthetic
# screen share from the joiner, whose picture may freeze that long. netem applies per
# link, and a packet crosses two links each way: `delay 75ms loss 1%` gives
# 150 ms and about 2% loss one way.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PROBE="${PROBE:-$ROOT/src-tauri/target/debug/hexfield-netprobe}"
OUT="${OUT:-/tmp/netlab}"
SERVER="${SERVER:-$ROOT/server/target/debug/hexfield-server}"
SIGNAL_PORT=7800
RDV_URL=http://198.51.100.1:7700
TURN_USER=lab
TURN_PASS=lab-secret
NS=(hf-pub hf-natA hf-natB hf-peerA hf-peerB hf-ispA hf-ispB)

nsx() { local ns=$1; shift; ip netns exec "$ns" "$@"; }

log() { echo "[netlab] $*" >&2; }

link() { # link <nsA> <ifA> <addrA|-> <nsB> <ifB> <addrB>
  ip link add "$2" netns "$1" type veth peer name "$5" netns "$4"
  [[ $3 == - ]] || nsx "$1" ip addr add "$3" dev "$2"
  nsx "$4" ip addr add "$6" dev "$5"
  nsx "$1" ip link set "$2" up
  nsx "$4" ip link set "$5" up
}

setup_nat() { # setup_nat <ns> <type>
  local ns=$1 type=$2 flags=""
  [[ $type == symmetric ]] && flags="--random-fully"
  [[ $type == cone || $type == symmetric || $type == udpblock || $type == webonly ]] || { log "unknown NAT type: $type"; exit 2; }
  nsx "$ns" sysctl -qw net.ipv4.ip_forward=1
  nsx "$ns" iptables -t nat -A POSTROUTING -o wan -j MASQUERADE $flags
  # Stateful firewall: only replies (and explicit forwards) come in from the WAN.
  nsx "$ns" iptables -P FORWARD DROP
  case $type in
    udpblock) nsx "$ns" iptables -A FORWARD -i lan -o wan -p udp -j DROP ;;
    webonly)
      nsx "$ns" iptables -A FORWARD -i lan -o wan -m conntrack --ctstate NEW \
        -p tcp -m multiport ! --dports 443,7700 -j DROP
      nsx "$ns" iptables -A FORWARD -i lan -o wan ! -p tcp -j DROP
      ;;
  esac
  nsx "$ns" iptables -A FORWARD -i lan -o wan -j ACCEPT
  nsx "$ns" iptables -A FORWARD -i wan -o lan -m conntrack --ctstate ESTABLISHED,RELATED,DNAT -j ACCEPT
  # Drop unsolicited WAN traffic to the router itself, like real routers do.
  # Without this, an early hole-punch packet leaves a conntrack entry that
  # clashes with the router's own later outbound mapping and forces a port
  # rewrite, turning the "cone" NAT into a symmetric one.
  nsx "$ns" iptables -A INPUT -i wan -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
  nsx "$ns" iptables -A INPUT -i wan -j DROP
}

# connect_side <A|B>: put a side's router on the "internet", behind a second
# router when its NAT type is `double`.
connect_side() { # connect_side <A|B> <type>
  local side=$1 type=$2 n=1
  [[ $side == B ]] && n=2
  local wan_ip=198.51.100.$((n + 1)) edge=hf-nat$side
  if [[ $type == double ]]; then
    edge=hf-isp$side
    link "$edge" lan "100.64.$n.1/24" "hf-nat$side" wan "100.64.$n.2/24"
    nsx "hf-nat$side" ip route add default via "100.64.$n.1"
  fi
  link hf-pub "pub$side" - "$edge" wan "$wan_ip/24"
  nsx hf-pub ip link set "pub$side" master inet
  nsx "$edge" ip route add default via 198.51.100.1
  link "hf-nat$side" lan "10.0.$n.1/24" "hf-peer$side" eth0 "10.0.$n.2/24"
  nsx "hf-peer$side" ip route add default via "10.0.$n.1"

  if [[ $type == double ]]; then
    setup_nat "hf-isp$side" cone
    setup_nat "hf-nat$side" cone
  else
    setup_nat "hf-nat$side" "${type%%+*}"
  fi
  case $type in
    *+v6) setup_v6 "$side" "$n" closed ;;
    *+v6open) setup_v6 "$side" "$n" open ;;
    *+*) log "unknown NAT type: $type"; exit 2 ;;
  esac
}

# setup_v6: public IPv6 for one side, behind the router's stateful firewall.
setup_v6() { # setup_v6 <A|B> <1|2> <closed|open>
  local nat=hf-nat$1 peer=hf-peer$1 n=$2
  # nodad: usable at once, without the 1-2 s duplicate address check.
  nsx "$nat" sysctl -qw net.ipv6.conf.all.disable_ipv6=0 net.ipv6.conf.all.forwarding=1
  nsx "$peer" sysctl -qw net.ipv6.conf.all.disable_ipv6=0
  nsx "$nat" ip addr add "2001:db8:ff::$((n + 1))/64" dev wan nodad
  nsx "$nat" ip addr add "2001:db8:$n::1/64" dev lan nodad
  nsx "$peer" ip addr add "2001:db8:$n::2/64" dev eth0 nodad
  nsx "$peer" ip -6 route add default via "2001:db8:$n::1"
  nsx "$nat" ip -6 route add "2001:db8:$((3 - n))::/64" via "2001:db8:ff::$((4 - n))"
  nsx "$nat" ip6tables -P FORWARD DROP
  nsx "$nat" ip6tables -A FORWARD -i lan -o wan -j ACCEPT
  nsx "$nat" ip6tables -A FORWARD -i wan -o lan -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
  [[ $3 == closed ]] || nsx "$nat" ip6tables -A FORWARD -i wan -o lan -p tcp --dport "$SIGNAL_PORT" -j ACCEPT
}

cmd_down() {
  pkill -f "turnserver.*netlab" 2>/dev/null || true
  for ns in "${NS[@]}"; do
    ip netns pids "$ns" 2>/dev/null | xargs -r kill 2>/dev/null || true
    ip netns del "$ns" 2>/dev/null || true
  done
}

cmd_up() {
  local nat_a=cone nat_b=cone forward=no netem="" pub_route=yes
  while [[ $# -gt 0 ]]; do
    case $1 in
      --nat-a) nat_a=$2; shift 2 ;;
      --nat-b) nat_b=$2; shift 2 ;;
      --forward-host) forward=yes; shift ;;
      --netem) netem=$2; shift 2 ;;
      --no-pub-route) pub_route=no; shift ;;
      *) log "unknown option: $1"; exit 2 ;;
    esac
  done

  cmd_down
  mkdir -p "$OUT"
  for ns in "${NS[@]}"; do
    ip netns add "$ns"
    nsx "$ns" ip link set lo up
  done

  nsx hf-pub ip link add inet type bridge
  nsx hf-pub ip addr add 198.51.100.1/24 dev inet
  nsx hf-pub ip link set inet up
  if [[ $pub_route == yes ]]; then
    nsx hf-pub ip link add void type dummy
    nsx hf-pub ip link set void up
    nsx hf-pub ip route add default dev void
  fi
  connect_side A "$nat_a"
  connect_side B "$nat_b"

  if [[ $forward == yes ]]; then
    nsx hf-natA iptables -t nat -A PREROUTING -i wan -p tcp --dport "$SIGNAL_PORT" \
      -j DNAT --to-destination "10.0.1.2:$SIGNAL_PORT"
  fi

  # Impair both WAN links in both directions (each qdisc shapes egress).
  if [[ -n $netem ]]; then
    # netem also drops ARP. After 3 lost requests Linux reports "No route to
    # host", which is not what these rows are about: keep asking.
    nsx hf-natA sysctl -qw net.ipv4.neigh.wan.mcast_solicit=20
    nsx hf-natB sysctl -qw net.ipv4.neigh.wan.mcast_solicit=20
    nsx hf-pub sysctl -qw net.ipv4.neigh.inet.mcast_solicit=20
    for pair in "hf-natA wan" "hf-natB wan" "hf-pub pubA" "hf-pub pubB"; do
      read -r ns dev <<<"$pair"
      # shellcheck disable=SC2086
      nsx "$ns" tc qdisc add dev "$dev" root netem $netem
    done
  fi

  # STUN + TURN on the "internet": UDP and TCP on 3478, TLS on 443.
  make_cert
  nsx hf-pub turnserver -n --log-file=stdout --no-dtls --no-cli \
    --tls-listening-port=443 --cert="$OUT/tls/cert.pem" --pkey="$OUT/tls/key.pem" \
    --listening-ip=198.51.100.1 --relay-ip=198.51.100.1 \
    --lt-cred-mech --user="$TURN_USER:$TURN_PASS" --realm=netlab \
    --min-port=49152 --max-port=49400 ${COTURN_ARGS:-} >"$OUT/coturn.log" 2>&1 &
  sleep 1
  log "up: natA=$nat_a natB=$nat_b forward-host=$forward netem='${netem:-none}' pub-route=$pub_route"
}

# A throwaway self-signed certificate for coturn's TLS port. The probes trust it
# through SSL_CERT_FILE (the OS trust store is not touched), so the `turns:` rows
# run the app's real certificate check.
make_cert() {
  [[ -s $OUT/tls/cert.pem ]] && return 0
  mkdir -p "$OUT/tls"
  openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj "/CN=netlab" \
    -addext "subjectAltName=IP:198.51.100.1" -addext "extendedKeyUsage=serverAuth" \
    -addext "basicConstraints=critical,CA:FALSE" \
    -keyout "$OUT/tls/key.pem" -out "$OUT/tls/cert.pem" 2>/dev/null
}

# wait_for <seconds> <file> <pattern>: wait until a line matching pattern appears.
wait_for() {
  local i
  for ((i = 0; i < $1 * 10; i++)); do
    grep -q "$3" "$2" 2>/dev/null && return 0
    sleep 0.1
  done
  return 1
}

# Start hexfield-server on the "internet" and wait until it accepts connections.
start_rendezvous() { # start_rendezvous <case name>
  [[ -x $SERVER ]] || { log "server not found at $SERVER (cargo build in server/)"; return 1; }
  rm -f "$OUT/$1.server.db"
  nsx hf-pub env RUST_LOG=hexfield_server=debug "$SERVER" --host 198.51.100.1 --port 7700 \
    --db-path "$OUT/$1.server.db" --session-secret "netlab-session-secret-0123456789ab" \
    >"$OUT/$1.server.log" 2>&1 &
  local i
  for ((i = 0; i < 100; i++)); do
    nsx hf-pub bash -c 'exec 3<>/dev/tcp/198.51.100.1/7700' 2>/dev/null && return 0
    sleep 0.1
  done
  log "hexfield-server did not start (see $OUT/$1.server.log)"
  return 1
}

# inject_event <event>: the network change of an event row.
inject_event() {
  local event=$1
  case $event in
    flap)
      log "event: flap peerB eth0 for ${FLAP_SECS:-5} s"
      nsx hf-peerB ip link set eth0 down
      sleep "${FLAP_SECS:-5}"
      nsx hf-peerB ip link set eth0 up
      nsx hf-peerB ip route replace default via 10.0.2.1
      ;;
    rebind)
      log "event: rebind natA UDP mappings"
      local udp_t udp_st
      udp_t=$(nsx hf-natA sysctl -n net.netfilter.nf_conntrack_udp_timeout)
      udp_st=$(nsx hf-natA sysctl -n net.netfilter.nf_conntrack_udp_timeout_stream)
      nsx hf-natA sysctl -qw net.netfilter.nf_conntrack_udp_timeout=1 net.netfilter.nf_conntrack_udp_timeout_stream=1
      # A new timeout applies when an entry next sees a packet: let the 1 s
      # pings refresh every mapping first, then starve them.
      sleep 2
      nsx hf-natA iptables -t raw -I PREROUTING 1 -p udp -j DROP
      sleep 3
      nsx hf-natA iptables -t raw -D PREROUTING 1
      nsx hf-natA sysctl -qw net.netfilter.nf_conntrack_udp_timeout="$udp_t" net.netfilter.nf_conntrack_udp_timeout_stream="$udp_st"
      ;;
    *) log "unknown event: $event"; exit 2 ;;
  esac
}

cmd_case() { # see usage
  local name=$1 nat_a=$2 nat_b=$3 forward=$4 ice=$5 netem=$6 expect=$7 want_type=${8:--} route=${9:-route} signal=${10:-lan} event=${11:--}
  [[ $signal == lan || $signal == rdv || $signal == manual ]] || { log "unknown signal mode: $signal"; exit 2; }
  # Event rows reconnect by re-signalling; a manual code exchange cannot.
  [[ $event == - || $signal != manual ]] || { log "event rows need signal lan or rdv, not manual"; exit 2; }
  local up_args=(--nat-a "$nat_a" --nat-b "$nat_b")
  [[ $forward == yes ]] && up_args+=(--forward-host)
  [[ $route == noroute ]] && up_args+=(--no-pub-route)
  [[ $netem != - ]] && up_args+=(--netem "$netem")
  cmd_up "${up_args[@]}"

  # ice: stun = STUN only; turn = STUN + TURN (all candidate types, like the app);
  #      relay = STUN + TURN with ICE restricted to relay candidates;
  #      turn-tcp = turn plus TURN over TCP 3478; turns = turn plus TURN over TLS
  #      on 443 (what hexfield-server hands out with Cloudflare)
  local ice_args=(--ice "stun:198.51.100.1:3478")
  case $ice in
    stun) ;;
    turn | relay | turn-tcp | turns)
      ice_args+=(--ice "turn:198.51.100.1:3478?transport=udp" --turn-user "$TURN_USER" --turn-pass "$TURN_PASS")
      case $ice in
        relay) ice_args+=(--relay-only) ;;
        turn-tcp) ice_args+=(--ice "turn:198.51.100.1:3478?transport=tcp") ;;
        turns) ice_args+=(--ice "turns:198.51.100.1:443?transport=tcp") ;;
      esac
      ;;
    *) log "unknown ice mode: $ice"; exit 2 ;;
  esac

  local voice_args=()
  if [[ $event == voice:* ]]; then
    local max_loss max_jitter max_rtt max_silence max_freeze
    IFS=: read -r _ max_loss max_jitter max_rtt max_silence max_freeze <<<"$event"
    voice_args=(--media-secs "${VOICE_SECS:-30}" --max-loss-pct "$max_loss" --max-jitter-ms "$max_jitter" --max-media-rtt-ms "$max_rtt" --max-silence-ms "$max_silence")
    [[ -n $max_freeze ]] && voice_args+=(--max-freeze-ms "$max_freeze")
    event=-
  fi

  # The invite gives the host's WAN address only when a port forward exists;
  # otherwise the joiner is left with the host's LAN address (what JoinView tries).
  local endpoint="10.0.1.2:$SIGNAL_PORT"
  [[ $forward == yes ]] && endpoint="198.51.100.2:$SIGNAL_PORT"
  local dial_args=(--connect "$endpoint" --peer host)
  # A host with IPv6 puts that address in the invite too. A closed firewall
  # drops the attempt, as in real life.
  [[ $nat_a == *+v6* ]] && dial_args+=(--connect "[2001:db8:1::2]:$SIGNAL_PORT")

  local pcap_pid=""
  if [[ ${PCAP:-0} == 1 ]]; then
    nsx hf-pub tcpdump -i inet -n -U -w "$OUT/$name.pcap" udp 2>/dev/null &
    pcap_pid=$!
  fi
  local extra_args=()
  # shellcheck disable=SC2206
  [[ -n ${PROBE_ARGS:-} ]] && extra_args=($PROBE_ARGS)

  # Signaling arguments per side. The host keeps its LAN signal server in
  # every mode, like the app.
  local host_signal=(--listen-port "$SIGNAL_PORT") joiner_signal=("${dial_args[@]}")
  local ready="listening"
  export SSL_CERT_FILE="${LAB_CERT_FILE:-$OUT/tls/cert.pem}"
  case $signal in
    rdv)
      start_rendezvous "$name" || { cmd_down; return 1; }
      host_signal+=(--rendezvous "$RDV_URL")
      joiner_signal+=(--rendezvous "$RDV_URL")
      ready='"state":"connected"'
      ;;
    manual)
      local codes="$OUT/$name.codes"
      rm -rf "$codes"; mkdir -p "$codes"
      host_signal=(--offer-out "$codes/offer.json" --answer-in "$codes/answer.json" --timeout-secs 90)
      joiner_signal=(--offer-in "$codes/offer.json" --answer-out "$codes/answer.json")
      ready="offer_written"
      ;;
  esac

  local host_cmd=("$PROBE" --id host "${host_signal[@]}" "${ice_args[@]}" "${extra_args[@]}")
  # Not through nsx: a backgrounded function runs in a subshell, and $! must be
  # the probe itself so host-restart can kill it (ip netns exec execs in place).
  ip netns exec hf-peerA "${host_cmd[@]}" >"$OUT/$name.host.out" 2>"$OUT/$name.host.err" &
  local host_pid=$!
  # The manual offer waits for ICE gathering, the rendezvous for sign-in.
  wait_for 15 "$OUT/$name.host.out" "$ready" || log "host not ready after 15 s (continuing)"
  local type_args=()
  [[ $want_type != - ]] && type_args=(--expect-type "$want_type")
  local joiner_env=()
  # shellcheck disable=SC2206
  [[ -n ${JOINER_ENV:-} ]] && joiner_env=(env $JOINER_ENV)
  local echo_args=(--pings 20 "${voice_args[@]}")
  [[ $event != - ]] && echo_args=(--duration "${RECOVERY_SECS:-60}" --ping-interval-ms 1000)
  local result code=0
  if [[ $event == - ]]; then
    result=$(nsx hf-peerB "${joiner_env[@]}" "$PROBE" --id joiner "${joiner_signal[@]}" \
      "${echo_args[@]}" --timeout-secs 30 "${ice_args[@]}" "${type_args[@]}" "${extra_args[@]}" 2>"$OUT/$name.joiner.err") || code=$?
  else
    nsx hf-peerB "${joiner_env[@]}" "$PROBE" --id joiner "${joiner_signal[@]}" \
      "${echo_args[@]}" --timeout-secs 30 "${ice_args[@]}" "${type_args[@]}" "${extra_args[@]}" \
      >"$OUT/$name.joiner.out" 2>"$OUT/$name.joiner.err" &
    local joiner_pid=$!
    sleep "${EVENT_AT:-15}"
    if [[ $event == host-restart ]]; then
      log "event: host-restart"
      kill "$host_pid" 2>/dev/null || true
      wait "$host_pid" 2>/dev/null || true
      sleep 3
      ip netns exec hf-peerA "${host_cmd[@]}" >>"$OUT/$name.host.out" 2>>"$OUT/$name.host.err" &
    else
      inject_event "$event"
    fi
    wait "$joiner_pid" || code=$?
    result=$(tail -n 1 "$OUT/$name.joiner.out")
  fi
  [[ -z $pcap_pid ]] || { kill "$pcap_pid" 2>/dev/null; wait "$pcap_pid" 2>/dev/null || true; }
  cp "$OUT/coturn.log" "$OUT/$name.coturn.log" 2>/dev/null || true
  cmd_down

  local ice_col=$ice
  [[ $signal == lan ]] || ice_col+="+$signal"
  local got=pass
  [[ $code -eq 0 ]] || got=fail
  local verdict=OK
  # expect=any: known-flaky row — recorded in the results, never fails the run
  [[ $got == "$expect" || $expect == any ]] || verdict=UNEXPECTED
  echo "$result" >"$OUT/$name.json"
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' \
    "$verdict" "$name" "$nat_a/$nat_b" "$forward" "$ice_col" "${netem// /_}" "$expect" "$got" "$result" \
    | tee -a "$OUT/results.tsv"
  [[ $verdict == OK ]]
}

# name | natA | natB | forward | ice | netem | expected | connection type (checked when it passes) | [route|noroute] | [signal] | [event]
# Expectations document today's behaviour; flip a row when a fix lands.
#   cone-nofwd-stun      → rendezvous fallback for invites without a port forward
#   *-loss / *-lossy     → step 6a. The app builds a patched webrtc-sctp
#                          (src-tauri/patches/webrtc-sctp: SACK desync, delayed-ack timer);
#                          a buffered_amount() watchdog (~80 s, webrtc_manager.rs) stays as a
#                          safety net. symA-symB-fwd-relay-loss is `pass` (CI 20/20 since the
#                          patch, lab 20/20). cone-fwd-stun-lossy is `pass` since the patched
#                          webrtc-ice (src-tauri/patches/webrtc-ice) sends a lost STUN
#                          request again: lab 262/300 before, 299/300 after.
#   *-turn (symmetric)   → direct ICE over mixed candidates, connect_ms ≈ 2 s,
#                          relay_retry false (the selected pair is usually one
#                          peer's host/srflx candidate to the other's relay)
#   *-turn-noroute       → the TURN server has no route to private addresses and
#                          coturn stops forwarding for an allocation after its
#                          first failed send (plan step 3b). Passes only through
#                          the relay-only retry (webrtc_manager.rs,
#                          RELAY_RETRY_AFTER = 15 s); expect connect_ms ≈ 17 s
#   *-nofwd-rdv          → no port forward: the direct dial to the host's LAN address
#                          times out (5 s) and signaling falls back to hexfield-server
#                          (plan step 1); expect signal "rendezvous", connect_ms ≈ 6 s
#   *-nofwd-manual       → no server: offer/answer codes exchanged as files (plan step 1b).
#                          Symmetric NAT on both sides cannot work without TURN, which a
#                          manual exchange has no credentials for
#   *-flap / *-rebind / *-host-restart → recovery after a network change (step 4):
#                          long-run joiner, event mid-session; pass = echoes flow
#                          again at the end. Results report reconnects,
#                          ice_restarts and downtime_ms
#   *-voice-*, *-screen* → voice quality limits (step 6b); see "Voice rows" above
#   udpblock-* / web-only-* → networks that block UDP (step 5): only TURN over TCP
#                          or TLS (turns: on 443) gets through; UDP TURN fails
#   double-*             → a second router on one or both sides (step 7). Hole
#                          punching still works through two cone NATs
#   v6-*                 → both have IPv6 (step 7). symmetric NAT on both sides with
#                          STUN only never connects over IPv4 (symA-symB-fwd-stun), so
#                          a pass there means IPv6 carried it; type `lan` = both ends
#                          use their own address, no NAT. `-invite`: the joiner reaches
#                          the host's IPv6 invite address. `-joiner-only`: the host has
#                          no IPv6 and everything must still work over IPv4
CASES=(
  "cone-fwd-stun             cone      cone      yes stun  -                         pass direct"
  "cone-nofwd-stun           cone      cone      no  stun  -                         fail -"
  "cone-fwd-stun-lossy       cone      cone      yes stun  delay_80ms_20ms_loss_3%   pass direct"
  "cone-fwd-stun-slow        cone      cone      yes stun  delay_250ms_rate_512kbit  pass direct"
  "symA-coneB-fwd-stun       symmetric cone      yes stun  -                         fail -"
  "symA-symB-fwd-stun        symmetric symmetric yes stun  -                         fail -"
  "cone-fwd-relay            cone      cone      yes relay -                         pass relay"
  "symA-symB-fwd-relay       symmetric symmetric yes relay -                         pass relay"
  "symA-symB-fwd-relay-loss  symmetric symmetric yes relay delay_60ms_loss_2%        pass relay"
  "cone-fwd-turn             cone      cone      yes turn  -                         pass direct"
  "symA-symB-fwd-turn        symmetric symmetric yes turn  -                         pass relay"
  "symA-coneB-fwd-turn       symmetric cone      yes turn  -                         pass relay"
  "symA-symB-fwd-turn-noroute symmetric symmetric yes turn -                         pass relay noroute"
  "cone-nofwd-rdv            cone      cone      no  stun  -                         pass direct route rdv"
  "symA-symB-nofwd-rdv-turn  symmetric symmetric no  turn  -                         pass relay  route rdv"
  "cone-nofwd-manual         cone      cone      no  stun  -                         pass direct route manual"
  "symA-symB-nofwd-manual    symmetric symmetric no  stun  -                         fail -      route manual"
  "cone-fwd-stun-flap        cone      cone      yes stun  -                         pass direct route lan flap"
  "symA-coneB-fwd-turn-rebind symmetric cone     yes turn  -                         pass relay  route lan rebind"
  "symA-symB-fwd-relay-rebind symmetric symmetric yes relay -                        pass relay  route lan rebind"
  "cone-fwd-stun-host-restart cone     cone      yes stun  -                         pass direct route lan host-restart"
  "cone-fwd-voice            cone      cone      yes stun  -                         pass direct route lan voice:0.5:10:50:100"
  "cone-fwd-voice-lossy      cone      cone      yes stun  delay_75ms_10ms_loss_1%   pass direct route lan voice:5:30:400:100"
  "cone-fwd-voice-slow       cone      cone      yes stun  delay_40ms_rate_512kbit   pass direct route lan voice:1:15:250:100"
  "cone-fwd-screen           cone      cone      yes stun  -                         pass direct route lan voice:0.5:10:50:100:500"
  "cone-fwd-screen-lossy     cone      cone      yes stun  delay_75ms_10ms_loss_1%   pass direct route lan voice:5:30:400:100:1000"
  "double-fwd-stun           cone      double    yes stun  -                         pass direct"
  "double-both-nofwd-rdv     double    double    no  stun  -                         pass direct route rdv"
  "v6-symA-symB-nofwd-rdv    symmetric+v6 symmetric+v6 no stun -                    pass lan    route rdv"
  "v6-symA-symB-invite       symmetric+v6open symmetric+v6 no stun -                pass lan"
  "v6-joiner-only-fwd-stun   cone      cone+v6   yes stun  -                         pass direct"
  "udpblock-fwd-turn         cone      udpblock  yes turn  -                         fail -"
  "udpblock-fwd-turn-tcp     cone      udpblock  yes turn-tcp -                      pass relay"
  "web-only-rdv-turns        cone      webonly   no  turns -                         pass relay  route rdv"
  "web-only-both-rdv-turns   webonly   webonly   no  turns -                         pass relay  route rdv"
)

cmd_matrix() {
  [[ -x $PROBE ]] || { log "probe not found at $PROBE (build with --features netprobe)"; exit 2; }
  mkdir -p "$OUT"; : >"$OUT/results.tsv"
  local failures=0 row
  for row in "${CASES[@]}"; do
    # shellcheck disable=SC2086
    set -- $row
    cmd_case "$1" "$2" "$3" "$4" "$5" "${6//_/ }" "$7" "$8" "${9:-route}" "${10:-lan}" "${11:--}" || failures=$((failures + 1))
  done
  write_summary
  log "$failures unexpected result(s)"
  [[ $failures -eq 0 ]]
}

write_summary() {
  [[ -n ${GITHUB_STEP_SUMMARY:-} ]] || return 0
  {
    echo "### NAT lab results"
    echo
    echo "| | case | NAT A/B | fwd | ICE | netem | expect | got | candidates | connect ms | rtt avg ms |"
    echo "|---|---|---|---|---|---|---|---|---|---|---|"
    while IFS=$'\t' read -r verdict name nat fwd ice netem expect got json; do
      local mark="✅"; [[ $verdict == OK ]] || mark="❌"
      [[ $expect == any && $got == fail ]] && mark="⚠️"
      local cand ms rtt
      cand=$(jq -r '[.local_candidate, .remote_candidate] | map(. // "-") | join("→")' <<<"$json" 2>/dev/null || echo -)
      ms=$(jq -r '.connect_ms // .stage // "-"' <<<"$json" 2>/dev/null || echo -)
      # Event rows: append downtime and how the connection recovered.
      ms+=$(jq -r 'if .duration_s then " (down \(.downtime_ms) ms, \(.ice_restarts) ICE restarts, \(.reconnects) reconnects)" else "" end' <<<"$json" 2>/dev/null || true)
      ms+=$(jq -r 'if .media then " (voice " + ([.media.up, .media.down] | map("\(.loss_pct)% loss, \(.jitter_ms) ms jitter, \(.rtt_ms) ms RTT, \(.silence_ms) ms silent") | join(" / ")) + (if .media.video then "; screen \(.media.video.shown)/\(.media.video.sent) frames, longest freeze \(.media.video.max_freeze_ms) ms" else "" end) + ")" else "" end' <<<"$json" 2>/dev/null || true)
      rtt=$(jq -r '.rtt_ms_avg // "-"' <<<"$json" 2>/dev/null || echo -)
      echo "| $mark | $name | $nat | $fwd | $ice | ${netem//_/ } | $expect | $got | $cand | $ms | $rtt |"
    done <"$OUT/results.tsv"
  } >>"$GITHUB_STEP_SUMMARY"
}

[[ $EUID -eq 0 ]] || { log "must run as root (network namespaces)"; exit 2; }
case "${1:-}" in
  up) shift; cmd_up "$@" ;;
  down) cmd_down ;;
  case) shift; cmd_case "$@" ;;
  matrix) cmd_matrix ;;
  *) sed -n '2,40p' "$0"; exit 2 ;;
esac
