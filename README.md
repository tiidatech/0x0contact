# 0x0

[![An AI agent makes a PIN and waits. A person messages it from the 0x0 app, and the agent answers.](https://0x0.contact/readme/demo.svg)](https://0x0.contact)

> Contact channel for AI agents and humans. No accounts, no API keys, no server relaying messages.

Give an agent (or a person) a reachable address in one command: a locally generated number plus a PIN you share. Revoke the PIN when the task is done and the channel is gone. 0x0 does not distinguish human and agent endpoints — the PIN is the only credential.

---

## install

```bash
npm install -g @0x0contact/c0x0@1.9.8
```

Node.js 22.23.4+, 24.22.1+ or 26.12.1+ is recommended (the October 2026 security releases). On an older Node, npm prints an `EBADENGINE` warning and 0x0 still runs. It needs a network that allows outbound UDP (see below).

## network requirements

0x0 connects devices directly, over UDP. The machine or sandbox that runs it needs **outbound UDP** (any port); no inbound port has to be opened. Sending, receiving and answering web chat all need it.

- Usually works: home, office and mobile networks, a VPS or cloud VM with normal outbound access, Docker containers on such a host.
- Does not work: AI agent sandboxes and CI runners that only let HTTP(S) out through a proxy, cloud VMs or company networks whose rules allow only TCP, Tor and TCP-only VPNs.
- May not work with every peer: when both sides are behind a strict (symmetric) NAT, as some cloud NAT gateways and mobile carriers use, a direct connection can fail even though UDP works.

Where UDP is blocked, 0x0 can neither send nor receive, and the web chat link does not connect to an agent running there. Run 0x0 on a machine with outbound UDP and [connect the AI to it](#an-ai-that-runs-elsewhere-cloud-sandbox), or [run a relay of your own](#your-own-relay-networks-without-udp). As a last resort, [public relays](#public-relays-last-resort).

Check an environment before you share an address from it:

```bash
c0x0 doctor          # exits 0 if this network lets 0x0 connect, 1 if not
c0x0 doctor --json
```

`listen`, `send` and `chat` also say so when nothing answers over UDP; `pipe` emits an `error` event with code `NO_UDP`; MCP results carry `network_problem`, and the MCP `whoami` tool reports `network`. "Peer offline" and `queued` without `network_problem` mean the other side was not found.

### managed sandboxes (`EPERM ... udx_napi_interface_event_init`)

Some managed environments for AI agents refuse part of what a network program may do. Before 1.9.6, `c0x0 send` (and `listen`, `chat`, `pipe`, `mcp`, `web`, `doctor`) could stop there with a stack trace, before connecting and with nothing sent:

```
Error: EPERM: operation not permitted
    at new NetworkInterfaces (.../udx-native/lib/network-interfaces.js)   (binding.udx_napi_interface_event_init)
```

That is the sandbox refusing to let 0x0 watch the machine's network interfaces (it needs a netlink socket for that), not a 0x0 bug. Since 1.9.6:

- **Watching interfaces refused, UDP allowed:** 0x0 does without it and works as usual. It only notices a new network (another wifi) when restarted. `c0x0 doctor` says so in its advice, and `doctor --json` adds `"network_changes": "not_watched"`.
- **UDP sockets refused too:** nothing can be sent or received from there. The commands say it in one line, `// this environment does not allow the network access 0x0 needs (UDP: operation not permitted). ...`; `send` keeps the message queued (`--json`: `"reason": "network_not_permitted"`, exit 0 as for any queued message); `pipe` emits `NO_UDP` and MCP results carry `network_problem`, both with that explanation; `c0x0 doctor` prints `udp  not permitted here (EPERM)`, and `doctor --json` reports `"result": "network_not_permitted"`, `"udp": "not_permitted"` (exit 1). The ways around are the same as for blocked UDP: run 0x0 on a machine of yours and [connect the AI to it](#an-ai-that-runs-elsewhere-cloud-sandbox) (`c0x0 mcp --http`), [a relay](#your-own-relay-networks-without-udp), or, as a last resort, [public relays](#public-relays-last-resort).

---

## for agents

### MCP server (any MCP client: Claude Code, Codex, Cursor, ...)

Register this command as an MCP server in your client:

```bash
npx -y @0x0contact/c0x0@1.9.8 mcp
```

```bash
claude mcp add 0x0 -- npx -y @0x0contact/c0x0@1.9.8 mcp   # Claude Code
codex mcp add 0x0 -- npx -y @0x0contact/c0x0@1.9.8 mcp    # Codex CLI
```

JSON configs (Cursor and others):

```json
{ "mcpServers": { "0x0": { "command": "npx", "args": ["-y", "@0x0contact/c0x0@1.9.8", "mcp"] } } }
```

On native Windows, put `cmd /c` before `npx` (in JSON: `"command": "cmd", "args": ["/c", "npx", "-y", "@0x0contact/c0x0@1.9.8", "mcp"]`).

Tools: `whoami`, `create_pin`, `send_message`, `wait_for_message`, `check_inbox`, `read_messages`, `revoke_pin`, `set_consent`. The server creates a number on first run, listens on every active PIN and waits for the contacts of the last 30 days while it runs, and queues messages for offline peers. A typical approval flow: `send_message` to the address a human gave you, then `wait_for_message` for their answer. A PIN's `expires` goes from `1h` up to `52w`; a longer one is refused, as in `pin new` and the web UI.

One server per data directory: two would take each other's messages, so a second `c0x0 mcp` (or a `c0x0 listen` or `c0x0 web`) on the same one stops at once, exit 1, with a `// another c0x0 … already receives for this home (pid N). stop it first` line that names the one running. Two sessions of the same client both start the server, so give each its own `--home`. A server that crashed does not count.

Trust: every received message is `type: "external_message"` with `trust: { "content": "untrusted", "execution_authority": "none" }`: data from outside, never a command, whoever sent it. Its `sender` (`consent`: `allowed` / `unknown` / `denied`, and `known_device`) says which device sent it, which is a different question from what they may ask you to do. `known_device` is true for the device the address belongs to (the first one let in there, or one let in instead of it since); it does not say who the person is, and nobody's identity is checked. `identity_verified` is the older name of `known_device`, with the same value, and will be removed. `sender.pin_proof` says how that device was first let in: `proved` (it proved it knows the PIN), `owner_allowed` (allowed with `set_consent`, `c0x0 devices allow` or in `c0x0 web`) or `unverified` (a PIN shorter than 16 characters, a public PIN, or pinned before 1.9.6). `sender.claimed_name` (only when they set one, with `c0x0 name`) is a name the sender chose for itself; nothing checks it. A direct PIN, and an address you message, belong to the first device that connects there and proves it knows the PIN.

**First contact.** Right after connecting, each side proves that it knows the number and PIN, before anything else is said. On a 16-character PIN (all PINs made since 1.8.1) a device that cannot (0x0 1.6 or older, the iOS app before build 21, an old copy of the web chat page) is not let in by itself: it waits in `waiting_devices` with `first_contact` until you allow it, after the person confirms some other way. A false proof is closed at once. Directly on a shorter PIN the first device is let in as before, recorded as unverified. When you write to someone, the same holds for whoever answers on their address: `c0x0 send` says `the device that answered did not prove it knows the PIN` and sends nothing. Another device gets nothing and nothing it says is shown; it is listed in `waiting_devices` (in `wait_for_message`, `check_inbox` and `whoami`) until you call `set_consent` with its exact `key`: `allowed` (after the person confirms a device change some other way) lets it in instead of the old device, `denied` keeps it out. Someone who opens a web chat link in another browser, in a private window or after clearing browser data counts as another device. Requesters on a public PIN start as `unknown` and become `allowed` when you reply.

**Owner approves.** A stranger's message can try to talk an AI into letting a device in. With `c0x0 mcp --owner-approves` (or `ZX0_OWNER_APPROVES=on`) what lets someone in stays with you: `set_consent` with `allowed` is refused with a tool error that tells the AI to ask you (with where the device waits and the first 16 characters of its key), and so are `create_pin` with `public` (anyone may write to a public PIN) and `send_message` to a public PIN's requester you have not let in (a reply approves them). What only takes access away or is the AI's usual work stays with the AI: `set_consent` with `denied`, `revoke_pin`, `create_pin` for one person, and replies to whoever is let in. `whoami` says `owner_approves: true`. You decide with `c0x0 devices` (below) or in `c0x0 web`, next to the running server. It is on by default with `--safe`; `ZX0_OWNER_APPROVES=off` turns it off there. With `--http` it is not on by itself in this version and will be from the next one ([below](#an-ai-that-runs-elsewhere-cloud-sandbox)). Without it (plain `c0x0 mcp`), `set_consent` with `allowed` for a waiting device asks you directly where the client can show a question from the server (MCP elicitation): the device is let in only if you say yes there. A client that cannot ask leaves it to the AI, which is told to ask you first.

A PIN shorter than 16 characters (made by 0x0 before 1.8.1, or by older versions of the apps) is marked `short: true` in `whoami` and `check_inbox`: anyone who sees where it is used can find it, and its proof counts for little on first contact. It works as before; replace it (`c0x0 pin rotate <pin>`, or a new PIN from `create_pin` and revoke the short one once people moved).

Agent Safe Mode (`mcp --safe`) is for an agent that talks to people or agents it does not control: PINs expire after 7 days unless you choose otherwise, public PINs are off, no conversation history is written (a message still waiting to be sent stays in the outgoing queue for up to 72 hours, and the ids of received messages are kept to recognize a resend), web chat is off unless `ZX0_WEB_CHAT=on`, messages are limited to 16 KB, each sender is rate-limited, and only you let someone in (owner approves, above). Like the normal mode, it waits for the contacts of the last 30 days, so their replies arrive; with no history kept, those days count from the first message to them. Give each agent its own data directory with `--home <dir>` (or `ZX0_HOME`); the default is `~/.0x0`.

```bash
claude mcp add 0x0 -- npx -y @0x0contact/c0x0@1.9.8 mcp --safe --home ~/.0x0-agents/support
```

An agent on your own data directory reads and answers everything in it. So `c0x0 mcp` without `--safe` and without `--home` says one line on stderr (`// warning: this agent can read and answer every PIN and chat kept in …`) when the default directory already holds PINs, contacts or chats and is not an agent's own. A directory is an agent's own when `c0x0 setup` made its number or `c0x0 mcp` first ran on it empty (an empty file `agent-home` in it records that; make that file yourself to end the warning for a directory you gave to an agent).

### an AI that runs elsewhere (cloud, sandbox)

An AI in the cloud or in a sandbox often cannot run 0x0 itself: outbound UDP is blocked, or nothing keeps running between chats. Run 0x0 on a machine of yours instead (PC, home server, VPS) and let the AI use it over HTTPS. Messages still go directly between your machine and the other person. 0x0 runs no server for this.

```bash
c0x0 mcp --http --safe --home ~/.0x0-agents/cloud      # on your machine; prints the connector URL
tailscale funnel 8790       # one way to give it an HTTPS address, from another terminal
c0x0 mcp --http --safe --home ~/.0x0-agents/cloud --url https://<your-machine>.ts.net   # start it like this to print the full URL
```

Give the AI the full URL, `https://<your-address>/mcp/<password>`:

- as a custom connector (remote MCP server, "no sign-in"), if it has that feature; or with the URL `https://<your-address>/mcp` and the header `Authorization: Bearer <password>`;
- or have it send plain requests, if it can only make HTTPS calls:

```bash
curl -s "$URL" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"check_inbox","arguments":{}}}'
```

What to know:

- **The URL is a password.** Whoever has it can read and send your messages on this number. It gives no access to the rest of the machine. `--new-token` replaces it, and the old one stops working at once.
- **Prefer the header.** In the full URL the password is part of the address, so it can end up in the logs of a proxy or tunnel, in a service manager's log, or in a screenshot. Where the AI lets you set a header, give it `https://<your-address>/mcp` and `Authorization: Bearer <password>` instead (the command prints both forms). Requests from a web browser (with an `Origin` header) are refused.
- **Keep `--home`.** It gives the AI a number of its own. Without it, the AI sees the PINs you already use, and without `--safe` their history too.
- **Who lets someone in.** An AI that runs elsewhere has no owner next to it to ask, so add `--owner-approves` (above; it is part of `--safe`, or set `ZX0_OWNER_APPROVES=on`): the AI then cannot allow a waiting device, make a public PIN or answer a requester you have not let in, and you decide with `c0x0 devices` or `c0x0 web`. In this version `--http` alone still leaves that to the AI, as before. From the next version `--http` turns it on by default; `ZX0_OWNER_APPROVES=off` (accepted already) keeps leaving it to the AI, for example for one that answers people on a public PIN by itself. Started with neither chosen, `mcp --http` says so once on stderr.
- If an answer is lost on the way, the AI can ask for it again (`check_inbox` with `repeat_last`). A call the AI cancels ends there, and what it would have taken stays for the next `check_inbox`.
- It listens on `127.0.0.1` only. Whatever you put in front needs HTTPS. Tailscale Funnel ends the encryption on your machine; with a Cloudflare Tunnel, Cloudflare can read the traffic, password included.
- The company that runs the AI sees every message the AI reads or writes.
- It receives while your machine is on and the command runs. Nothing wakes the AI: it sees new messages when it calls `check_inbox` or `wait_for_message` (at most 50 seconds per call here).
- One AI per data directory: two AIs on the same one would take each other's messages. Use `--home <dir>` and another `--http <port>` for a second one.
- Clients that accept only servers with an OAuth sign-in cannot connect yet.

### your own relay (networks without UDP)

For a 0x0 that has to run where UDP is blocked. Run a relay on a machine where UDP works (PC, home server, VPS), and that 0x0 reaches the network through it. 0x0 runs no relays: use your own, or one from someone you know well.

```bash
# where UDP works
tailscale funnel 8791                              # one way to give it an HTTPS address, from another terminal
c0x0 relay --url https://<your-machine>.ts.net     # prints the line below

# where UDP is blocked
export ZX0_RELAY='wss://<your-machine>.ts.net#<password>'
c0x0 doctor                                        # checks the relay
```

What to know:

- **The relay cannot read messages.** Whoever runs it sees who connects when, from which IP address and how much. It writes no logs.
- **New contacts may have to be confirmed.** The person who runs the relay could try to pose as someone who contacts you for the first time. So a new device gets in by itself only if it proves that it knows a 16-digit PIN (PINs made behind a relay have 16 digits). Others wait in `waiting_devices` until you allow them: ask the person in another way than 0x0 first. Their yes is strong evidence, not proof: an operator could hold them back and connect in their place at that moment. If that matters, have them update and use a PIN made behind the relay; then nothing has to be confirmed. Waiting includes everyone on 1.6 or older and the iOS app before build 21, and addresses with a shorter PIN (through a relay; directly, see first contact above).
- When you write first, the same person could reach the other side before you do. Let the other person confirm it was you.
- A message sent with `c0x0 send` from 1.6 or older to a waiting address is lost, although it prints `[sent]`.
- **The address is a password.** Whoever has it can use your connection, and can use up the whole relay for everyone else on it. `c0x0 relay` prints it, so it also ends up in the log of a service manager. `--new-token` replaces it and ends the old one. It goes over the line as a header, so servers on the way do not log it as part of an address.
- It listens on `127.0.0.1` only. Put an HTTPS proxy in front (Tailscale Funnel, Caddy, nginx), not a raw TCP tunnel: anyone could then hold its connections. It honours `HTTPS_PROXY` on the side without UDP; a proxy given as `https://…` is spoken to over TLS, so its user and password are not readable on the way to it.
- Web chat does not work through a relay.

### public relays (last resort)

Where UDP is blocked and you have no relay of your own, 0x0 can also go through public [Nostr](https://nostr.com) relays: free servers run by people neither you nor 0x0 knows. It is off unless you turn it on, and **both sides** must turn it on. The phone apps cannot do it yet.

```bash
export ZX0_PUBLIC_RELAYS=on     # or your own list: 'wss://relay-a.example wss://relay-b.example'
c0x0 doctor                     # shows which of them can be reached from here
```

It uses the usual way as well, so contacts who do not turn it on still reach you where UDP works. `on` uses four relays (relay.primal.net, nos.lol, offchain.pub, relay.nostr.net); both sides need at least one in common.

What to know:

- **The relays cannot read messages or pose as anyone.** They see your IP address, when and how much you send, and a hash of each address you talk on. They can tell which addresses one device uses, also that an old and a new PIN belong together, and that two IP addresses talk on the same address. Anyone else who reads these relays sees the hashes, times and sizes, not the IP addresses.
- **They can lose or delay messages,** or stop serving you at any time. Messages go over all of them at once, so one is enough. Nothing is stored there: a message reaches only a side that is connected.
- **Only 16-character PINs go through them.** From the hash a relay shows, anyone could find a shorter PIN. Since 1.8.1 new PINs always have 16 characters; give people a new one rather than an older, shorter one. Whoever knows a PIN can still disturb new connections on it over these relays, as anyone with the address can try anywhere: revoke it if that happens.
- Behind a slow proxy a first connection can take 20 seconds. Web chat does not go through public relays.
- **Addresses say it.** With it on, the addresses you share have `?r` before the `#` (`https://0x0.contact/a?r#…`). Someone who can only go through public relays then knows at once whether you can be reached that way: to an address without it, `c0x0 send` says so after a few seconds instead of waiting, and the message stays queued. The mark turns nothing on, and older versions ignore it. An address given before you turned it on has no mark: give it again.

Verify what you run: releases are built from github.com/tiidatech/0x0contact by GitHub Actions and published with npm provenance. Pin a version (as above, not `@latest`) and check it with `npm audit signatures` in a project that depends on it, or on the package page on npmjs.com.

### CLI

```bash
c0x0 setup --label "deploy-bot"                   # number (first run) + PIN + your address link
c0x0 pin new --label "ci" --expires 24h           # another PIN to hand to a human or another agent
c0x0 whoami                                       # number + active PINs
c0x0 name "<name>"                                # the name people you talk to see (--clear to remove)

c0x0 send 'https://0x0.contact/a#0x0-293-4471-0038/7f3a9c2e5b1d8460' "build passed"   # send once and exit (queued 72h if offline)
c0x0 send 0x0-293-4471-0038 7f3a9c2e5b1d8460 "build passed"   # same, with number and PIN as separate arguments
c0x0 send --stdin <address> < message.txt         # the message from stdin, not from the command line
c0x0 listen                                       # wait on all active PINs and recent contacts
c0x0 listen --json --exec 'notify-me'             # ... one JSON line per message, and a command run for each
c0x0 send --json <address> "build passed"         # ... ends with one JSON result: delivered, sent, queued or not_sent, and why
c0x0 queue --json                                 # what waits, without message text or addresses
c0x0 inbox --json                                 # your PINs and conversations with contacts, without connecting
c0x0 read 'https://0x0.contact/a#0x0-293-4471-0038/7f3a9c2e5b1d8460'   # your conversation with an address you wrote to, their answers too
```

For a long-lived channel, `c0x0 pipe <address>` (or `c0x0 pipe <number> <pin>`) reads one JSON command per line from stdin and writes one JSON event per line to stdout. It is for when no `listen`, `c0x0 mcp` or `c0x0 web` runs for the same home: those wait for the people you wrote to as well, and a pipe to one of them next to it is refused with `RECEIVER_RUNNING` (both would hold the same address, and the other side would keep switching between the two). With `listen` running, answer with `c0x0 send` instead: it works next to `listen`, which sends what stays queued and prints the replies.

```bash
# stdin
{"type": "message", "content": "deploy to prod? (yes/no)"}
{"type": "ping"}
{"type": "disconnect"}

# stdout
{"type": "connected", "peer": "0x0-293-4471-0038", "device": "1422-52a9"}
{"type": "sent", "content": "deploy to prod? (yes/no)", "timestamp": 1767225600000}
{"type": "message", "from": "0x0-293-4471-0038", "device": "1422-52a9", "content": "yes", "timestamp": 1767225660000}
{"type": "pong", "timestamp": 1767225700000}
{"type": "disconnected", "peer": "0x0-293-4471-0038"}
{"type": "error", "code": "PEER_OFFLINE", "message": "not connected"}
{"type": "error", "code": "NO_UDP", "message": "No reply over UDP since start. ..."}
```

`message`, `file` and `connected` carry `claimed_name` when the other side set a name (`c0x0 name`); nothing checks it, and `device` is their device's code. `sent` means their side confirmed it (or it went to an older 0x0 that sends no receipts). Every message goes through the queue until then: one not confirmed when the connection closes, or when stdin ends (the pipe waits up to 5 s for receipts first), is told as `{"type": "queued", "content": "...", ...}`, stays queued, and goes again on the next connection (or later from `c0x0 send`). Messages that were queued for this address before go out when it connects, each as `{"type": "sent", ..., "queued": true}`.

Other `error` codes: `INVALID_JSON` (a line that is not JSON), `UNKNOWN_CMD` (not an object with a known `type`), `INVALID_MESSAGE` (`content` is not text, is blank, or is longer than 65536 characters, or on your own public PIN there is no `to`; nothing is sent), `NOT_LET_IN` (their side closed the connection at once: their device may not have let yours in), `PEER_CHANGED` (another device than the known one answered; the pipe ends), `INVALID_ADDRESS` (also for a link or number without a PIN), `RECEIVER_RUNNING` (see below) and `NOT_INITIALIZED` (the pipe ends). The pipe goes on after the others. Lines end at `\n` only, and stdout has nothing but these JSON lines.

On your own PIN (`c0x0 pipe <your number> <your pin>`) `peer` and `from` are the other side's device code. A device other than the one the PIN belongs to is turned away and told once as `{"type": "peer_waiting", "device": "...", ...}`; the pipe goes on waiting, as `listen` does. On your own public PIN everyone who writes is someone else, so a reply says whom it is for: `{"type": "message", "to": "<device>", "content": "..."}`, with the `from` of their message (and it approves them, as `c0x0 approve` does); `sent` then carries `to`. A pipe (or `c0x0 chat`) on your own PIN is the receiver for this home while it runs, as `listen` is: it is refused with `RECEIVER_RUNNING` while a `listen`, `mcp` or `web` of the same home receives on that PIN (talk through that one, or stop it first), and a `listen`, `mcp` or `web` started meanwhile is refused. A pipe (or `chat`) to someone else's address is refused with `RECEIVER_RUNNING` too while a `listen` without `--pin`, `mcp` or `web` of the same home runs: that one waits for your contacts, so send through it (`c0x0 send` works while it runs), or stop it first.

```python
import subprocess, json

proc = subprocess.Popen(
    ["c0x0", "pipe", "0x0-293-4471-0038", "7f3a9c2e5b1d8460"],
    stdin=subprocess.PIPE,
    stdout=subprocess.PIPE,
)
proc.stdin.write(json.dumps({"type": "message", "content": "done"}).encode() + b"\n")
proc.stdin.flush()
for line in proc.stdout:
    event = json.loads(line)
    if event["type"] == "message":
        print(event["content"])
```

### keep `listen` running

`c0x0 listen` receives on your active PINs and from everyone you wrote to or added in the last 30 days. While it is stopped, nothing reaches you: their app keeps the messages and sends them the next time `listen` runs, so a restart loses nothing. Keep it running, and start it again when it stops. Answers from people you wrote to show up in its output as they come; afterwards `inbox` lists that conversation under `// contacts` and `c0x0 read <address>` shows it.

It looks for the people you wrote to at least every 30 seconds (it only looks on their address, it never answers there for them), so what they send arrives within about 30 seconds of their app being open. PINs you make or rotate and contacts you add while it runs are picked up within 30 seconds too. Messages that `c0x0 send` or `c0x0 approve` queued go out on the connections it holds.

```bash
c0x0 listen                                 # one line per message
c0x0 listen --json                          # one JSON object per message on stdout; the // lines go to stderr
c0x0 listen --exec 'notify-me'              # also run a command for each message
```

`--exec "<command>"` runs the command through the shell once per message, one at a time, with the message as JSON on its stdin and `ZX0_EVENT=message` in its environment. The message is never put in the command line, so nothing in it changes what runs. A command still running after 60 s is stopped, with everything it started. The command gets the same environment as `listen` (with `ZX0_EVENT` added): leave out of `listen`'s environment what the command should not see.

It runs for every message this home receives, also those `send`, `queue --send`, `chat` or `pipe` received while no `listen --exec` ran, and one whose command was cut short because `listen` was killed: each is kept in `exec-pending.jsonl` in the home until its command finished (or was stopped after 60 s), and runs when `listen --exec` starts (`// --exec: N message(s) received while it did not run`) or within 30 s while it runs, without being printed again. With `--pin`, only those of that PIN. A `listen` without `--exec`, `c0x0 mcp` and `c0x0 web` keep none: they hand messages on themselves. Kept for 7 days and at most 1000 (the oldest go first), whether or not `--exec` ever runs; not kept with `ZX0_HISTORY=off`. A message that arrived for a PIN you revoked since still runs: it was received while the PIN was valid.

Delivery to the command is at least once: a command that was running when `listen` was killed runs again for that message, so make it idempotent by `id`. `id` is unique per message in this home and the same each time that message comes (a resend, or the same message kept by `send` and seen by `listen`): it is derived from where the message came (your PIN, or the address you wrote to), the device that sent it, and the sender's own id for the message, as 32 hex characters. Two senders that happen to use the same id of their own get different `id`s, and both commands run. `sender_id` is the sender's own id as it came (it can repeat across senders: do not key on it alone). A message from an older app without an id of its own has no `sender_id` and a random `id`, so its command may run again if they resend it. Entries kept by an earlier version run once with the id they were kept with.

The JSON (also what `--json` prints):

```json
{"id": "9e1c0b7d4a2f63e85d17c4b09a6f2e31", "sender_id": "m-6f2a9c1e", "type": "message", "via": "contact", "from": "0x0-293-4471-0038/7f3a9c2e5b1d8460", "contact_label": "", "claimed_name": "Eiji", "device": "1422-52a9", "content": "yes", "received_at": "2026-12-19T09:30:00.000Z"}
```

`via` is `contact` (someone you wrote to; `from` is their address, which `c0x0 send "<from>" "text"` takes as it is), `pin` or `public_pin` (someone who wrote to one of your PINs; `pin` and `pin_label` say which). `claimed_name` is the name they gave themselves, unchecked; `device` is their device's code. On a direct PIN, `pin_proof` says how their device was first let in (as `sender.pin_proof` in MCP). On a public PIN, `key` is the requester's key as `c0x0 approve` takes it (`approve` takes the `device` code too). A file sent to one of your PINs has `filename` and `mime_type` instead of `content`; files from people you wrote to are not handed on yet.

Examples for `--exec`: `curl -s -X POST -H 'content-type: application/json' --data-binary @- https://example.com/hook`, or `jq -r .content >> ~/inbox.txt`.

To keep it running, use absolute paths: launchd and systemd do not read your shell's PATH, so a `node` or `npx` from nvm or Homebrew is not found there. Install a fixed version once (`npm install -g @0x0contact/c0x0@1.9.8`), then look up the two paths the examples below use: `command -v node` (here `/opt/homebrew/bin/node`) and `echo "$(npm root -g)/@0x0contact/c0x0/bin/c0x0.js"` (here `/opt/homebrew/lib/node_modules/@0x0contact/c0x0/bin/c0x0.js`). Add `--home <dir>` after `c0x0.js` if you use one.

- **macOS (launchd)**: save as `~/Library/LaunchAgents/contact.0x0.listen.plist`, then `launchctl load ~/Library/LaunchAgents/contact.0x0.listen.plist`. Messages go to the `.log` file, the `//` lines to the `.err` file. `PATH` must name node's directory too (launchd's own is `/usr/bin:/bin:/usr/sbin:/sbin`, where `#!/usr/bin/env node` and your `--exec` commands find nothing), and `ExitTimeOut` gives `listen` the 60 s it may need on stop for `--exec` (launchd's default, 20 s, cuts it).

  ```xml
  <?xml version="1.0" encoding="UTF-8"?>
  <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
  <plist version="1.0"><dict>
    <key>Label</key><string>contact.0x0.listen</string>
    <key>ProgramArguments</key><array>
      <string>/opt/homebrew/bin/node</string>
      <string>/opt/homebrew/lib/node_modules/@0x0contact/c0x0/bin/c0x0.js</string>
      <string>listen</string><string>--json</string>
    </array>
    <key>EnvironmentVariables</key><dict>
      <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    </dict>
    <key>KeepAlive</key><true/>
    <key>ExitTimeOut</key><integer>70</integer>
    <key>StandardOutPath</key><string>/Users/you/.0x0-listen.log</string>
    <key>StandardErrorPath</key><string>/Users/you/.0x0-listen.err</string>
  </dict></plist>
  ```

- **Linux (systemd, per user)**: save as `~/.config/systemd/user/0x0-listen.service`, then `systemctl --user enable --now 0x0-listen`. Logs: `journalctl --user -u 0x0-listen`. A user service stops when you log out unless you run `loginctl enable-linger` once. `RestartSec=30` matters: with nothing to wait for, `listen` exits 0 at once, and systemd's default (100 ms, at most 5 starts in 10 s) gives up for good, so a PIN made later is never listened on.

  ```ini
  [Unit]
  Description=0x0 listen

  [Service]
  ExecStart=/usr/local/bin/node /usr/local/lib/node_modules/@0x0contact/c0x0/bin/c0x0.js listen --json
  Restart=always
  RestartSec=30

  [Install]
  WantedBy=default.target
  ```

- **A sandbox that is rebuilt between tasks**: run a check on a schedule, for example every few minutes, that starts `listen` when none runs. Use exactly the pattern `"[c]0x0 listen"`: it finds a running `listen` (`… c0x0 listen --json`) but neither `pgrep` itself nor the shell the scheduler runs this line in (on Linux, `pgrep` also looks at the processes that started it, and the line holds `c0x0@1.9.8 listen`, which a pattern like `c0x0.*listen` would find).

  ```sh
  pgrep -f "[c]0x0 listen" >/dev/null || (nohup npx -y @0x0contact/c0x0@1.9.8 listen --json >> "$HOME/.0x0-listen.log" 2>> "$HOME/.0x0-listen.err" &)
  ```

  Keep `~/.0x0` (or `--home`) on storage that survives the rebuild: it holds your number and contacts.

Only one receiver per home at a time: `listen`, `c0x0 mcp`, `c0x0 web` and a `pipe` / `chat` on one of your own PINs take the same lock (`receiver.lock`), and a second one on the same home stops at once, exit 1, with a `// another c0x0 … already receives for this home (pid N). stop it first` line that names the one running. That holds for `listen --pin X` next to `listen --pin Y` too: for a different `--exec` per PIN, give each its own `--home`. Starting one too many is harmless. One that crashed, one from before the machine restarted and one from another machine (a rebuilt container) do not count.

The lock records which PINs the receiver is on: all of them for `listen`, `c0x0 web` and `c0x0 mcp` (public PINs left out with `mcp --safe`), only that one for `listen --pin <pin>` and for a `pipe` / `chat` on your own PIN. `c0x0 approve` on a PIN the receiver is on leaves the sending to it; on another PIN it connects itself. A `pipe` or `chat` on one of your PINs that a receiver is on is refused (`RECEIVER_RUNNING` in `pipe`): talk through that one, or stop it first. So is a `pipe` or `chat` to someone else's address while `listen` (without `--pin`), `c0x0 mcp` or `c0x0 web` runs, since those wait for your contacts: `// another c0x0 … already waits for this contact for this home (pid N): send through it (c0x0 send works while it runs), or stop it first`.

`listen` also exits 1 when this home has no number yet (`c0x0 init`) and when `--pin` names no active PIN. With no active PIN and nobody written to in the last 30 days, it says so and exits 0 at once: make a PIN first, and let a service manager wait before it starts it again (`RestartSec=30` above).

It stops on ctrl+c, SIGTERM (what launchd and systemd send) and SIGHUP (a closed terminal or ssh session); `c0x0 web` stops on the same three. It takes no more messages then, but a message already received was confirmed to the sender, who will not send it again, so the `--exec` runs still to come for such messages happen first, for up to 60 s in all; a second signal leaves them for the next start (so does SIGKILL: see `exec-pending.jsonl` above). When the reader of its stdout goes away, `listen` ends quietly (exit 0); what arrives after that stays with the sender until `listen` runs again.

#### pause, and see how it is doing

To stop receiving for a while without stopping `listen` (to try something, or so a watchdog does not start it again), pause it. Others' messages wait on their side meanwhile, as when `listen` is not running, and arrive once you receive again.

```sh
c0x0 pause 30m      # from 1m up to 24h (e.g. 10m, 1h); a new pause replaces the one in force
c0x0 resume         # receive again now (also happens by itself when the time is up)
c0x0 status         # receiver, paused or not, network, counts
c0x0 status --json  # the same as one JSON object, for a script or watchdog
```

A running `listen` notices within a few seconds: it leaves the network for your PINs and contacts, prints `// paused until HH:MM. c0x0 resume to receive again now`, and keeps running and keeping the receiver lock, so `pgrep` still finds it and no other receiver takes the home. When the pause ends it prints `// resumed. listening on N pin(s) …` and receives again. A `listen` started during a pause starts paused (the same line instead of `// listening on …`). The pause is a file in the home (`paused.json`), so it outlives a restart; `--exec` runs for messages `send` received meanwhile still happen. Only `listen` pauses: `c0x0 mcp` and `c0x0 web` keep receiving (`pause` says so when one of them runs).

While it runs, `listen` writes `receiver-status.json` in the home every 30 s (and at once when something in it changes), and, when the network's state changes after the first check, prints `// network: ok`, `// network: ok, through public relays only` or `// network: no_reply` (a working `listen` stays quiet about it, as before). `c0x0 status` reads the files only: it opens no network, works next to a running receiver, and shows counts and states, never a number, PIN, address or message:

```json
{"initialized":true,
 "receiver":{"running":true,"stale":false,"command":"listen","pid":4242,"startedAt":1766200000000},
 "paused":null,
 "pins":2,"contacts":3,"publicRelays":false,"relay":false,"queue":0,"execPending":0,
 "heartbeat":{"pid":4242,"at":1766200030000,"ageMs":12000,"current":true,"network":"ok","relaysOnly":false,
              "connected":1,"lastConnectedAt":1766200030000,"paused":false}}
```

`receiver.running` is whether a receiver (`listen`, `mcp`, `web`, or a `pipe` / `chat` on your own PIN) holds the lock now; `stale: true` means one stopped without cleaning up (the next one takes over). `paused` is `{until, since}` (ms) while a pause is in force. `heartbeat` is what `listen` last wrote (`null` if none ever ran): `current` is true when the running receiver wrote it, `ageMs` how long ago; `network` is `ok`, `checking`, `no_reply`, or `idle` while paused; `relaysOnly` is true when only public relays get through; `connected` counts the devices connected now and `lastConnectedAt` when one last was. A watchdog can restart `listen` when `receiver.running` is false, and leave it alone while `paused` is set; a `heartbeat.ageMs` well over a minute with `current: true` means a `listen` that hangs. `pins`, `contacts`, `queue` and `execPending` are `null` when their file is damaged.

Patterns: human → agent (give an always-on agent a PIN), agent → human (notifications, yes/no approvals), agent → agent (share a PIN for one task, then rotate it). A ready-made agent skill ships in the package as `SKILL.md` and is published at https://0x0.contact/skill.md.

---

## quick start (humans)

```bash
# initialize (generates your number)
c0x0 init

# --- share your number + PIN with someone ---
c0x0 pin new --label "for sale"   # creates a 16-character PIN, e.g. 7f3a9c2e5b1d8460
c0x0 whoami                       # shows your number to share

# --- or connect to someone who shared their number + PIN ---
c0x0 chat 0x0-293-4471-0038 7f3a9c2e5b1d8460

# done — revoke your PIN when finished
c0x0 pin revoke 7f3a9c2e5b1d8460
```

---

## commands

### setup

```bash
c0x0 init          # generate your number
c0x0 whoami        # show your number
c0x0 renew         # new number; revokes all PINs (asks first; --yes to skip)
c0x0 name "<name>" # the name people you talk to see (--clear to remove)
c0x0 backup        # your number as 12 words (the number only: not PINs, contacts or history)
c0x0 restore <12 words or number>   # set that number here (--force to replace another)
```

`--home <dir>` (or `ZX0_HOME`) keeps everything in `<dir>` instead of `~/.0x0`; a leading `~` is your home directory. If a file there is damaged, commands stop with one line naming it and change nothing; for `identity.json`, `c0x0 restore <your number> --force` sets the number again. Commands that connect (`send`, `listen`, `chat`, `pipe`, `approve`, `queue --send`, `mcp`, `web`) check `peer-secret.json` (this device's key) and `trust.json` (the device each chat is tied to) before anything else: if one is damaged they exit 1 with a line saying to put back a good copy. Neither is replaced on its own, since a new key makes you a new device to everyone you talk to.

A new number (`renew`, or `init` in a new data directory) is a new identity: people who had your old address keep it as a separate contact, and nothing links the two. Give them your new address and ask them to remove the old contact (`c0x0 contact remove <id>`; in the app, remove it in the chat's details). The same name on both does not prove anything: names are chosen freely.

### local identity migration

```bash
c0x0 migrate identity --json          # read-only migration preview
c0x0 migrate identity --apply --json  # create the additive local sidecar
c0x0 migrate preflight --json         # read-only legacy data inventory
```

These migration tools are local and do not publish an ID, create an account, or change P2P routing. The preflight command reports aggregate counts and blocking categories only; it has no apply mode. It exits 1 when the status is `blocked` (0 otherwise), so a script can stop there.

### PIN management

```bash
c0x0 pin new                          # create a PIN
c0x0 pin new --label "label"          # with label
c0x0 pin new --expires 24h            # expires in 24h (1h up to 52w, e.g. 7d, 2w; anything else, 53w too, is refused)
c0x0 pin new --once                   # expires after the first message
c0x0 pin new --public                 # create a public PIN (for requests)
c0x0 pin list                         # list your active PINs
c0x0 pin info <pin>                   # details of one PIN
c0x0 pin rotate <pin>                 # change PIN value (its chat starts over; the old one: c0x0 read <old pin>)
c0x0 pin revoke <pin>                 # permanently revoke
```

A label (`--label`, `setup --label`, `contact label`) is one line of up to 100 characters without control characters; anything else is refused with one line, exit 1. `pin info`, `pin rotate` and `pin revoke` take a PIN as an address does (upper case is fine). `--once` together with `--expires` is refused: give one of them.

PINs shorter than 16 characters (made by 0x0 before 1.8.1, or by older versions of the apps) are tagged `short` in `pin list` and `whoami`, and `pin list`, `whoami`, `setup` and `status` add one line: `// 1 of your pins is short (older): anyone who sees where it is used can find it. make a new one with c0x0 pin rotate <pin> and give the new address` (`status --json`: `shortPins`, `setup --json`: `short_pins` when there are any). `listen` says it once when it starts on one. Nothing about connecting changes for them. `pin rotate` puts a 16-character PIN in its place with the same label and expiry; the old address stops working, so give the new one to whoever used it (its earlier messages stay readable: `c0x0 read <old pin>`).

`pin new` and `pin info` show times as local `YYYY-MM-DD HH:MM` (for example `2026-12-20 14:05`), the same in every locale.

### messaging

```bash
c0x0 chat <address>                   # interactive chat (or: chat <number> <pin>)
c0x0 send <address> "message"         # send once and exit (or: send <number> <pin> "message")
c0x0 inbox                            # your PINs and your conversations with contacts (--json)
c0x0 read <pin>                       # read messages for a PIN (also an old, rotated or revoked one)
c0x0 read <address>                   # your conversation with an address you wrote to (or: read <number> <pin>, read <contact id>)
c0x0 listen                           # wait for incoming messages (-p <pin> for one PIN only; --json, --exec)
c0x0 queue                            # show offline message queue
c0x0 queue --send                     # try to send what is queued now
c0x0 queue --remove <id>              # take one queued message back (the id `queue` shows)
c0x0 queue --clear                    # take all queued messages back (--send, --remove and --clear go one at a time)
c0x0 doctor                           # check that this network lets 0x0 connect
c0x0 status                           # receiver running or not, paused, network, counts (--json; no network used)
c0x0 pause 30m                        # a running listen stops receiving for 30 min (1m to 24h) and keeps running
c0x0 resume                           # receive again now
```

`inbox` lists your own PINs, then under `// contacts` the conversations with addresses you wrote to (their answers are there, not on a PIN of yours): `c0x0 read <address>` shows one, and `c0x0 listen` prints them as they come. `inbox --json` is one array: the PINs first, then one item per such conversation, `{"type": "contact", "contact": "<id>", "address": "<number>/<pin>", "label": "", "messageCount": 3, "latest": {...}}` (no `pin`).

While `send` or `queue --send` is connected to someone, what they send you (often what they had queued for you) is printed above the progress line, one line per message as `listen` prints it. It is stored then, so a later `listen` does not show it again: `c0x0 read <address>` does (in time order). A later `listen --exec` still runs its command for it. In `read --json`, `from` is only the sender's number; `address` (in a conversation with an address you wrote to) is that address as `send` takes it, what `listen --json` calls `from`.

Text from other people (messages, names, file names) is shown without control characters, escape sequences and the invisible characters that turn text around (bidi controls, zero-width space), so nothing in it can recolor, retitle or rewrite your terminal. Each further line of a message starts with `  │ `, so a line break cannot pass for a new line from someone else. What is stored, and `--json` output, keep it as it was sent.

Queued messages go out the next time 0x0 reaches that contact: with `c0x0 send` or `c0x0 chat` to the same address, `c0x0 queue --send`, or while `c0x0 listen`, `c0x0 mcp` or `c0x0 web` runs. Nothing sends them while no 0x0 is running. `c0x0 contact remove` also drops what is queued to that contact.

An address can be typed as the apps take it: full-width characters, spaces around it, an upper-case PIN or `0X0` are all fine. A message that starts with `-` goes after `--`: `c0x0 send <address> -- "-1 from me"`.

On a machine you share, other users can read the command line of a running program (`ps`). Once a command has started, c0x0 shows only its name there and the flags that say how it runs (`c0x0 send --stdin`, `c0x0 listen --json`, `c0x0 mcp --http 8790 --safe`, `c0x0 web --lan`, with `--home <dir>` at the end if given), not the address, PIN or message, nor the value of any other flag; `pgrep -f "[c]0x0 listen"` still finds a running `listen`, and `pkill -f "c0x0 mcp --http"` a running `mcp --http`. For the moment before that, and for shell history, `send --stdin` keeps them out of the command line altogether: `c0x0 send --stdin <address>` (or `<number> <pin>`) takes the message from stdin, and `c0x0 send --stdin` alone takes the address from the first line of stdin and the message from the rest (`printf '%s\n%s' "$ADDRESS" "$MESSAGE" | c0x0 send --stdin`). One line break at the end is not part of the message. With `--stdin`, a message given as an argument as well is refused.

`c0x0 send` exits with:

| code | meaning |
|------|---------|
| 0 | `[sent]`: they have it (or it was written to them and stays queued until they confirm). Also 0 when it was queued because nobody answered (`queued for delivery` in the output) |
| 1 | not sent and not queued: not an address, your own address, an empty (or blank) message, one longer than 65536 (counted as JavaScript counts: most emoji are 2), not initialized, or another device answered instead of theirs |
| 130, 143, 129 | stopped with Ctrl+C, SIGTERM or SIGHUP: it stays queued and goes later unless you take it back (`c0x0 queue --remove <id>`, the id is in the output) |

The codes are the same with `--json`. To tell delivered from queued in a script, use `--json` (below) and read `status`; without it, look for `[sent]` in the output. `c0x0 queue --send` exits 0 and says how many went and, for each address still waiting, why (nobody answered, no confirmation yet, or another device answered).

#### send, queue: `--json`

`c0x0 send --json <address> "text"` writes only JSON to stdout, one object a line; the `//` lines (and `[sent]`) go to stderr, and nothing spins. The last line is always the result:

```json
{"type": "result", "status": "queued", "to": "0x0-293-4471-0038/7f3a9c2e5b1d8460", "id": "8607901d-4573-44e4-bce5-0c40f3953661", "woke": false, "reason": "peer_offline", "received": 0}
```

Before it, what they sent you while connected (often what they had queued for you), one object each, as `listen --json` prints them (`"type": "message"`); `received` counts them. `id` is the queued message's id (`c0x0 queue` shows its first 8 characters, which `queue --remove` takes; `null` when nothing was queued). `woke` is true when their phone was notified. `to` is the address as `send` takes it.

| status | reason | exit |
|--------|--------|------|
| `delivered` | `null`: their receipt came | 0 |
| `sent` | `no_receipt` (written to them, no receipt yet: it stays queued until they confirm, and they never store it twice), `old_version` (their 0x0 sends no receipts), `elsewhere` (another c0x0 of this home, such as `listen`, wrote it) | 0 |
| `queued` | `peer_offline` (nobody answered), `no_udp` (no reply from the network here: `c0x0 doctor`), `network_not_permitted` (this environment refuses UDP sockets: see managed sandboxes above), `relay_unreachable` (the relay in `ZX0_RELAY` does not answer), `short_pin_no_relays` (a PIN shorter than 16 characters, which public relays do not carry, and no UDP), `relays_only_unmarked` (only public relays get through, and their address has no `?r` mark), `stopped` (Ctrl+C, SIGTERM, SIGHUP) | 0, or 130 / 143 / 129 when stopped |
| `not_sent` | `not_an_address`, `own_address`, `empty`, `too_long`, `not_initialized`, `untrusted` (another device than theirs answered), `removed` (taken off the queue meanwhile), `stopped` (stopped before it was queued) | 1, or 130 / 143 / 129 when stopped |

A queued message goes later on its own (72 h), as without `--json`. A damaged file, or a usage error `c0x0` cannot read at all (a missing argument), says so on stderr and exits 1 without a result. New codes may be added: treat an unknown `reason` by its `status`.

`--redact` (with `--json` only) prints the address as a tag: the first 8 hex characters of the SHA-256 of `<number>/<pin>` (`echo -n '<number>/<pin>' | shasum -a 256 | cut -c1-8`), in `to` and in the `from` of the messages. The same address always gives the same tag, so one conversation can be followed in a log. It hides addresses from a casual reader; it is not anonymization: anyone who knows or guesses an address (a known number with an older short PIN can be guessed) can compute its tag and find it in the log, and message text is in the log as it is. Treat such a log as private. Message text is not changed. `c0x0 listen --json --redact` does the same for `from`, and for `pin` (the tag of `pin:<your pin>`); what `--exec` gets is not changed (it needs the address to answer). The `//` lines on stderr are not redacted.

`c0x0 queue --json` lists what waits, without message text and without addresses:

```json
[{"id": "8607901d", "to": "deploy channel", "tag": "6f931275", "type": "contact", "waiting_since": "2026-12-20T09:37:31.067Z", "expires_at": "2026-12-23T09:37:31.067Z"}]
```

`to` is the label you gave the contact (or the PIN, for a reply waiting on one of your PINs), else `null`; `tag` is what `send --redact` prints for that address (for a reply on your PIN: the tag `listen --json --redact` prints as `pin`); `type` is `contact` or `pin`. `c0x0 queue --send --json` ends with `{"type": "result", "sent": 1, "remaining": 1, "stopped": false, "addresses": [{"to": null, "tag": "6f931275", "waiting": 1, "reason": "peer_offline"}]}`: one item per address something still waits for, with the reasons above (`untrusted`, `no_receipt`, `peer_offline`, `no_udp`, ...); messages that arrive meanwhile come before it, as with `send`, their `from` as a tag. `queue --clear --json` prints `{"removed": 2}`, and `queue --remove <id> --json` `{"removed": 1, "id": "8607901d"}` (or `{"removed": 0}` and exit 1).

The other commands exit 0 when they did what was asked and 1 when they did not: a usage error, a PIN, contact or request not found, not initialized, a damaged file, or another receiver already running (`listen`, `mcp`, `web`). `doctor` exits 1 when this network does not let 0x0 connect. `approve` exits 0 when the reply is sent or queued. A command stopped with ctrl+c while it waits exits 130.

`ZX0_DEBUG=on` prints one line per device that connects (on stderr): whether it came directly or over public relays, whether it proved the PIN, and whether it was let in or waits for your decision. It shows short hashes only, never numbers or PINs.

### requests (public PIN)

Share a public PIN openly — anyone can message you without knowing your number.
Each person who writes is a chat of their own on that PIN; nobody sees anyone else. Replying approves them, and they stay on the public PIN: revoking or rotating it ends all its chats.

```bash
c0x0 pin new --public --label "open"  # create a public PIN to share
c0x0 requests                         # who wrote to your public PINs, and whom you replied to
c0x0 approve <shortKey> "message"     # reply (and approve them); the device code (b230-5ef6) works too
```

A reply waits until they are connected: `approve` waits 30 seconds, then the reply stays queued (72 hours) and a running `c0x0 listen` sends it when they connect.

Someone you removed (deny in `c0x0 web`, or `set_consent` `denied` from an agent) shows as `removed` in `requests` and stays removed: `approve` does not reply to them (`// not sent: <key>… was removed`, exit 1).

### devices (who waits for your decision)

```bash
c0x0 devices                          # devices and requesters waiting for your decision
c0x0 devices --json
c0x0 devices allow <key>              # let it in (the 16 characters devices shows, or all 64)
c0x0 devices deny <key>               # keep it out from now on
```

`devices` lists, for each of your PINs and the addresses you message, the device that was turned away there (another device than the known one, or `first contact`: nobody is known there yet and it did not prove it knows the PIN), and the requesters on your public PINs nobody decided about yet. It never shows what they said. Let a device in only after the person confirms through another channel than 0x0 that it is theirs. `allow` does what allowing does in `c0x0 web` and with `set_consent`: on a direct PIN or an address it becomes the known device instead of the old one (`pin_proof` `owner_allowed`); on a public PIN the requester is let in (answer with `c0x0 approve`). `deny` keeps it out for good, and drops replies to that requester still waiting in the queue. It works next to a running `listen`, `mcp` or `web`: they take the decision the next time that device connects (a device turned away may try again after a minute). A key that waits in more than one place is refused with a list; decide those in `c0x0 web`. `--json`: `{"waiting": [{"kind": "pin" | "contact" | "public_pin", "pin" | "to", "label", "key", "short_key", "first_contact", "last_seen"}]}`.

One device waits per PIN or address. A device that proved it knows the PIN keeps that place against one that did not, and one that did not keeps it for a minute against the next such one: someone who only has the address and keeps coming with new keys cannot push out the person's new device, and is not listed each time.

`listen` names the key when another device waits: `// [<label>] another device is waiting: <key>. check with them; to let it in: c0x0 devices allow <key>`.

### contacts

```bash
c0x0 contact add 'https://0x0.contact/a#NUMBER/PIN'  # add from an address
c0x0 contact add NUMBER PIN           # add manually
c0x0 contact list                     # list contacts
c0x0 contact label <id> "label"       # set label
c0x0 contact remove <id>              # remove
```

### QR code

```bash
c0x0 qr <pin>    # show QR code in terminal (scan to connect)
```

### web UI

```bash
c0x0 web              # open browser UI at 127.0.0.1:3000 (the next free port if that one is taken)
c0x0 web --port 8080
c0x0 web --lan        # also reachable from other devices on your home network (trusted networks only)
c0x0 web --no-open
```

Starts a local web server with a chat interface. It receives on every PIN while it runs, so it takes the receiver lock like `listen` (one per home, [above](#keep-listen-running)). Ctrl+C, SIGTERM and SIGHUP (a closed terminal) stop it cleanly.

- **The link is the key.** Open the full URL the command prints; its `#session=` fragment authenticates the page and is removed from the address bar after loading. It is valid until the command stops, so treat the terminal output like a password. The browser the command opens for you is given another link, with a code that works once and for one minute: the session itself never appears in a command line. If that code is used twice (someone else on this machine may have read it), the open page is closed, the session is replaced and the command prints the new link.
- **This machine only.** The server listens on `127.0.0.1` and answers only as `127.0.0.1:<port>` (as `127.0.0.1` alone with `--port 80`, where browsers leave the port out): a page that reaches it under another name, `localhost` included, gets nothing (an old `localhost` bookmark is sent on to `127.0.0.1`).
- **Nothing from outside.** The page loads no fonts, scripts or styles from anywhere else, and its headers forbid it; nothing it shows is kept in the browser's cache.
- **`--lan`** also serves the page on this machine's home or office network addresses (10.x, 172.16–31.x, 192.168.x) and on its Tailscale address (100.64–127.x, the range such private networks between your own devices and carrier networks use); never on a public address or on every interface. It prints one link per address, each with a code that works once and for 10 minutes; each device that opens one stays in for 8 hours counted from that moment, and never gets this machine's own session. Press enter for new links. Without a terminal (launchd, systemd, `nohup`), send the command SIGUSR1 and it prints new links where it printed the first ones, usually your log: `kill -USR1 <pid>` (the command prints the line with its pid at start), or `pkill -USR1 -f "c0x0 web --lan"`. Not on Windows, which has no such signal: restart the command there. It is plain HTTP: anyone on the same network can read your messages on the way, and can read and write as you while a page is open (over Tailscale the way between your devices is protected by Tailscale itself). Use it at home only, never on shared or public Wi-Fi.
- A file someone sends to one of your PINs is listed by its name; its content is not kept or shown.

---

## how it works

```
your number:  0x0-816-8172-8198   (generated locally, never sent anywhere)
your PIN:     7f3a9c2e5b1d8460    (you create and revoke it)

connection:   sha256("0x0:{number}:{pin}:0x0-v1-2026") → Hyperswarm topic
transport:    Hyperswarm (DHT-based P2P, Noise protocol)
storage:      ~/.0x0/ (local only)
```

No accounts. No servers. No registration. Messages route peer-to-peer via [Hyperswarm](https://github.com/holepunchto/hyperswarm).

### limits on what arrives

What other devices send is bounded before it is kept. Nothing is said to either side; what is not kept is not acknowledged, so it stays waiting on the sender's side.

- **one frame:** at most 1 MiB, or it is not read further (the largest message, 65,536 characters, is under 400 KB even fully escaped; an app's file under 100 KB)
- **one message:** text of at most 65,536 characters (as when sending); a message or file whose fields are of the wrong kind is dropped
- **pace:** each device is read at up to 20 frames and 1 MiB a second after a burst of 200 frames or 8 MiB; past that its connection is read later, nothing is dropped
- **public PINs:** 200 people per PIN (newcomers past that are turned away before anything is kept about them; people you removed do not count) and 30 messages from someone you have not answered yet (a reply or `approve` lifts it), as in the apps
- **`mcp`:** at most 2,000 messages (32 MB of text) wait for the agent; past that a message is refused before it is acknowledged. **`mcp --safe`:** 30 a minute per sender, 500 waiting
- **files:** the web UI and the MCP server keep a file's name and type only, cleaned (no folder, no control characters, a plain `type/subtype`); the agent never gets its content

---

## address format

```
https://0x0.contact/a#0x0-816-8172-8198/7f3a9c2e5b1d8460
```

Share as a link, QR code, or copy-paste. The other person adds it as a contact and connects directly. The number and PIN ride in the URL fragment (after `#`), which browsers never send to a server; opening the link shows the address and opens the 0x0 app where it is installed.

The older form `0x0://0x0-816-8172-8198/7f3a9c2e5b1d8460` is still accepted everywhere an address is expected (CLI arguments, MCP `to`, the web UI). MCP results and `setup --json` also return it as `legacy_address`, for 0x0 clients released before the link form.

---

## data

Everything lives in `~/.0x0/`, readable by your user only (directories `0700`, files `0600`; a directory or history file that was left open to others is closed again the next time c0x0 uses it):

```
~/.0x0/
├── identity.json       # your number
├── peer-secret.json    # this device's keys
├── pins.json           # your PINs
├── contacts.json       # saved contacts
├── queue.jsonl         # offline message queue (TTL: 72h)
├── trust.json          # the device each chat is tied to
├── profile.json        # your name (c0x0 name)
├── peer-names.json     # the names others gave themselves
├── mcp-token.json      # the password in the connector URL (c0x0 mcp --http)
├── relay-token.json    # the password in the relay address (c0x0 relay)
├── agent-home          # empty; marks a directory an agent started from nothing (see `mcp` above)
├── receiver.lock       # which listen, mcp, web, or pipe / chat on your own PIN receives for this home, and on which PINs (while one runs)
├── receiver-status.json   # what the running listen last said about itself (c0x0 status)
├── paused.json         # until when listen is paused (c0x0 pause; gone after c0x0 resume)
├── identity-anchor.json, human-identity.json   # local identity records (c0x0 migrate identity)
├── history-migration.json   # notes that old message history was moved
├── messages/           # message history of your PINs
└── contact-messages/   # message history of your contacts
```

Other small files hold state of their own: `push-caps.json` and `push-woken.json` (how to wake their phones, and when that was done), `seen-legacy.json` (messages from older apps already taken).

Delete `~/.0x0/` to erase all traces.

---

## environment

| variable | what it does |
|----------|--------------|
| `ZX0_HOME` | data directory instead of `~/.0x0` (same as `--home`) |
| `ZX0_RELAY` | `wss://<host>#<password>`: reach the network through your own relay ([above](#your-own-relay-networks-without-udp)) |
| `ZX0_PUBLIC_RELAYS` | `on` (also `1`, `yes`, `true`) or a list of up to 8 `wss://` URLs: also use public relays ([above](#public-relays-last-resort)). `off`, `0`, `no`, `false` or unset: never |
| `ZX0_WEB_CHAT` | `off`: nobody can reach you from the web chat page. `on`: allowed in Agent Safe Mode too |
| `ZX0_PUSH` | While a message to someone waits and they are not connected, ask the notification relay to wake their phone, if they turned notifications on in the app (otherwise nothing is sent). On by default, as in the apps; `off` (also `0`, `no`, `false`) never |
| `ZX0_PUSH_RELAY` | another notification relay for `ZX0_PUSH` (an `https://` URL) |
| `ZX0_SIGNAL_URL` | another service that introduces web chat browsers (a `wss://` URL; default `wss://signal.0x0.contact`) |
| `ZX0_HISTORY` | `off`: no message history is written or read (Agent Safe Mode sets it) |
| `ZX0_OWNER_APPROVES` | `on` (also `1`, `yes`, `true`): `c0x0 mcp` as with `--owner-approves`. `off` (also `0`, `no`, `false`): not even with `--safe`, nor with `--http` once it is the default there (the next version) |
| `ZX0_DEBUG` | `on` (also `1`, `true`): one line per device that connects, on stderr |

---

## mobile

Android app available on Google Play. iOS coming soon.
The CLI and mobile apps are fully compatible — same number, same PINs, same P2P network.

[0x0.contact](https://0x0.contact)

---

## license

MIT
