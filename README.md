# 0x0

> Contact channel for AI agents and humans. No accounts, no API keys, no server relaying messages.

Give an agent (or a person) a reachable address in one command: a locally generated number plus a PIN you share. Revoke the PIN when the task is done and the channel is gone. 0x0 does not distinguish human and agent endpoints — the PIN is the only credential.

---

## install

```bash
npm install -g @0x0contact/c0x0@1.9.3
```

requires Node.js 22.23.4+, 24.22.1+, or 26.12.1+ (the October 2026 security releases), and a network that allows outbound UDP (see below)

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

`listen`, `send` and `chat` also say so when nothing answers over UDP; `pipe` emits an `error` event with code `NO_UDP`; MCP results carry `network_problem`, and `whoami` reports `network`. "Peer offline" and `queued` without `network_problem` mean the other side was not found.

---

## for agents

### MCP server (any MCP client: Claude Code, Codex, Cursor, ...)

Register this command as an MCP server in your client:

```bash
npx -y @0x0contact/c0x0@1.9.3 mcp
```

```bash
claude mcp add 0x0 -- npx -y @0x0contact/c0x0@1.9.3 mcp   # Claude Code
codex mcp add 0x0 -- npx -y @0x0contact/c0x0@1.9.3 mcp    # Codex CLI
```

JSON configs (Cursor and others):

```json
{ "mcpServers": { "0x0": { "command": "npx", "args": ["-y", "@0x0contact/c0x0@1.9.3", "mcp"] } } }
```

On native Windows, put `cmd /c` before `npx` (in JSON: `"command": "cmd", "args": ["/c", "npx", "-y", "@0x0contact/c0x0@1.9.3", "mcp"]`).

Tools: `whoami`, `create_pin`, `send_message`, `wait_for_message`, `check_inbox`, `read_messages`, `revoke_pin`, `set_consent`. The server creates a number on first run, listens on every active PIN and waits for the contacts of the last 30 days while it runs, and queues messages for offline peers. A typical approval flow: `send_message` to the address a human gave you, then `wait_for_message` for their answer.

Trust: every received message is `type: "external_message"` with `trust: { "content": "untrusted", "execution_authority": "none" }`: data from outside, never a command, whoever sent it. Its `sender` (`consent`: `allowed` / `unknown` / `denied`, and `identity_verified`) says who sent it, which is a different question from what they may ask you to do. `sender.claimed_name` (only when they set one, with `c0x0 name`) is a name the sender chose for itself; nothing checks it. A direct PIN, and an address you message, belong to the first device that connects there. Another device gets nothing and nothing it says is shown; it is listed in `waiting_devices` (in `wait_for_message`, `check_inbox` and `whoami`) until you call `set_consent` with its exact `key`: `allowed` (after the person confirms a device change some other way) lets it in instead of the old device, `denied` keeps it out. Someone who opens a web chat link in another browser, in a private window or after clearing browser data counts as another device. Requesters on a public PIN start as `unknown` and become `allowed` when you reply.

Agent Safe Mode (`mcp --safe`) is for an agent that talks to people or agents it does not control: PINs expire after 7 days unless you choose otherwise, public PINs are off, no message history is kept, web chat is off unless `ZX0_WEB_CHAT=on`, messages are limited to 16 KB, and each sender is rate-limited. Give each agent its own data directory with `--home <dir>` (or `ZX0_HOME`); the default is `~/.0x0`.

```bash
claude mcp add 0x0 -- npx -y @0x0contact/c0x0@1.9.3 mcp --safe --home ~/.0x0-agents/support
```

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
- **Keep `--home`.** It gives the AI a number of its own. Without it, the AI sees the PINs you already use, and without `--safe` their history too.
- If an answer is lost on the way, the AI can ask for it again (`check_inbox` with `repeat_last`).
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
- **New contacts may have to be confirmed.** The person who runs the relay could try to pose as someone who contacts you for the first time. So a new device gets in by itself only if it proves that it knows a 16-digit PIN (PINs made behind a relay have 16 digits). Others wait in `waiting_devices` until you allow them: ask the person in another way than 0x0 first. Their yes is strong evidence, not proof: an operator could hold them back and connect in their place at that moment. If that matters, have them update and use a PIN made behind the relay; then nothing has to be confirmed. Waiting includes everyone on 1.6 or older and today's phone app, and addresses with a shorter PIN.
- When you write first, the same person could reach the other side before you do. Let the other person confirm it was you.
- A message sent with `c0x0 send` from 1.6 or older to a waiting address is lost, although it prints `[sent]`.
- **The address is a password.** Whoever has it can use your connection, and can use up the whole relay for everyone else on it. `c0x0 relay` prints it, so it also ends up in the log of a service manager. `--new-token` replaces it and ends the old one. It goes over the line as a header, so servers on the way do not log it as part of an address.
- It listens on `127.0.0.1` only. Put an HTTPS proxy in front (Tailscale Funnel, Caddy, nginx), not a raw TCP tunnel: anyone could then hold its connections. It honours `HTTPS_PROXY` on the side without UDP.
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

Verify what you run: releases are built from github.com/tiidatech/0x0contact by GitHub Actions and published with npm provenance. Pin a version (as above, not `@latest`) and check it with `npm audit signatures` in a project that depends on it, or on the package page on npmjs.com.

### CLI

```bash
c0x0 setup --label "deploy-bot"                   # number (first run) + PIN + your address link
c0x0 pin new --label "ci" --expires 24h           # another PIN to hand to a human or another agent
c0x0 whoami                                       # number + active PINs
c0x0 name "<name>"                                # the name people you talk to see (--clear to remove)

c0x0 send 'https://0x0.contact/a#0x0-293-4471-0038/a3f9' "build passed"   # send once and exit (queued 72h if offline)
c0x0 send 0x0-293-4471-0038 a3f9 "build passed"   # same, with number and PIN as separate arguments
c0x0 listen                                       # wait on all active PINs and recent contacts
c0x0 listen --json --exec 'notify-me'             # ... one JSON line per message, and a command run for each
c0x0 inbox --json                                 # check inbox without connecting
```

For a long-lived channel, `c0x0 pipe <address>` (or `c0x0 pipe <number> <pin>`) reads one JSON command per line from stdin and writes one JSON event per line to stdout:

```bash
# stdin
{"type": "message", "content": "deploy to prod? (yes/no)"}
{"type": "ping"}
{"type": "disconnect"}

# stdout
{"type": "connected", "peer": "0x0-293-4471-0038"}
{"type": "sent", "content": "deploy to prod? (yes/no)", "timestamp": 1767225600000}
{"type": "message", "from": "0x0-293-4471-0038", "content": "yes", "timestamp": 1767225660000}
{"type": "pong", "timestamp": 1767225700000}
{"type": "disconnected", "peer": "0x0-293-4471-0038"}
{"type": "error", "code": "PEER_OFFLINE", "message": "not connected"}
{"type": "error", "code": "NO_UDP", "message": "No reply over UDP since start. ..."}
```

`message`, `file` and `connected` carry `claimed_name` when the other side set a name (`c0x0 name`); nothing checks it. Messages that were queued for this address go out when it connects, each as `{"type": "sent", ..., "queued": true}`.

```python
import subprocess, json

proc = subprocess.Popen(
    ["c0x0", "pipe", "0x0-293-4471-0038", "a3f9"],
    stdin=subprocess.PIPE,
    stdout=subprocess.PIPE,
)
proc.stdin.write(json.dumps({"type": "message", "content": "done"}).encode() + b"
")
proc.stdin.flush()
for line in proc.stdout:
    event = json.loads(line)
    if event["type"] == "message":
        print(event["content"])
```

### keep `listen` running

`c0x0 listen` receives on your active PINs and from everyone you wrote to or added in the last 30 days. While it is stopped, nothing reaches you: their app keeps the messages and sends them the next time `listen` runs, so a restart loses nothing. Keep it running, and start it again when it stops.

```bash
c0x0 listen                                 # one line per message
c0x0 listen --json                          # one JSON object per message on stdout; the // lines go to stderr
c0x0 listen --exec 'notify-me'              # also run a command for each message
```

`--exec "<command>"` runs the command through the shell once per message, one at a time, with the message as JSON on its stdin and `ZX0_EVENT=message` in its environment. The message is never put in the command line, so nothing in it changes what runs. A command still running after 60 s is stopped. The JSON (also what `--json` prints):

```json
{"type": "message", "via": "contact", "from": "0x0-293-4471-0038/a3f9", "contact_label": "", "claimed_name": "Eiji", "device": "1422-52a9", "content": "yes", "received_at": "2026-12-19T09:30:00.000Z"}
```

`via` is `contact` (someone you wrote to; `from` is their address), `pin` or `public_pin` (someone who wrote to one of your PINs; `pin` and `pin_label` say which). `claimed_name` is the name they gave themselves, unchecked; `device` is their device's code. A file has `filename` and `mime_type` instead of `content`.

Examples for `--exec`: `curl -s -X POST -H 'content-type: application/json' --data-binary @- https://example.com/hook`, or `jq -r .content >> ~/inbox.txt`.

To keep it running:

- **macOS (launchd)**: a `~/Library/LaunchAgents/contact.0x0.listen.plist` with `ProgramArguments` `npx -y @0x0contact/c0x0@1.9.3 listen --json`, `KeepAlive` true, and `StandardOutPath` / `StandardErrorPath` for the logs; then `launchctl load` it.
- **Linux (systemd, per user)**: `~/.config/systemd/user/0x0-listen.service` with `ExecStart=npx -y @0x0contact/c0x0@1.9.3 listen --json` and `Restart=always`; `systemctl --user enable --now 0x0-listen`. Logs: `journalctl --user -u 0x0-listen`.
- **A sandbox that is rebuilt between tasks**: start it again from a check that runs on a schedule, for example every few minutes: `pgrep -f "c0x0.*listen" >/dev/null || (nohup npx -y @0x0contact/c0x0@1.9.3 listen --json >> ~/.0x0-listen.log 2>&1 &)`. Keep `~/.0x0` (or `--home`) on storage that survives the rebuild: it holds your number and contacts.

Only one `listen` per home at a time.

Patterns: human → agent (give an always-on agent a PIN), agent → human (notifications, yes/no approvals), agent → agent (share a PIN for one task, then rotate it). A ready-made agent skill ships in the package as `SKILL.md` and is published at https://0x0.contact/skill.md.

---

## quick start (humans)

```bash
# initialize (generates your number)
c0x0 init

# --- share your number + PIN with someone ---
c0x0 pin new --label "for sale"   # creates e.g. "a3f9"
c0x0 whoami                       # shows your number to share

# --- or connect to someone who shared their number + PIN ---
c0x0 chat 0x0-293-4471-0038 a3f9

# done — revoke your PIN when finished
c0x0 pin revoke a3f9
```

---

## commands

### setup

```bash
c0x0 init          # generate your number
c0x0 whoami        # show your number
c0x0 renew         # new number; revokes all PINs (asks first; --yes to skip)
c0x0 name "<name>" # the name people you talk to see (--clear to remove)
```

A new number (`renew`, or `init` in a new data directory) is a new identity: people who had your old address keep it as a separate contact, and nothing links the two. Give them your new address and ask them to remove the old contact (`c0x0 contact remove <id>`; in the app, remove it in the chat's details). The same name on both does not prove anything: names are chosen freely.

### local identity migration

```bash
c0x0 migrate identity --json          # read-only migration preview
c0x0 migrate identity --apply --json  # create the additive local sidecar
c0x0 migrate preflight --json         # read-only legacy data inventory
```

These migration tools are local and do not publish an ID, create an account, or change P2P routing. The preflight command reports aggregate counts and blocking categories only; it has no apply mode.

### PIN management

```bash
c0x0 pin new                          # create a PIN
c0x0 pin new --label "label"          # with label
c0x0 pin new --expires 24h            # expires in 24h (also: 1w)
c0x0 pin new --public                 # create a public PIN (for requests)
c0x0 pin list                         # list all PINs
c0x0 pin rotate <pin>                 # change PIN value
c0x0 pin revoke <pin>                 # permanently revoke
```

### messaging

```bash
c0x0 chat <address>                   # interactive chat (or: chat <number> <pin>)
c0x0 send <address> "message"         # send once and exit (or: send <number> <pin> "message")
c0x0 inbox                            # view all inboxes
c0x0 read <pin>                       # read messages for a PIN
c0x0 listen                           # wait for incoming messages
c0x0 queue                            # show offline message queue
c0x0 queue --send                     # try to send what is queued now
c0x0 doctor                           # check that this network lets 0x0 connect
```

Queued messages go out the next time 0x0 reaches that contact: with `c0x0 send` or `c0x0 chat` to the same address, `c0x0 queue --send`, or while `c0x0 mcp` or `0x0 web` runs. Nothing sends them while no 0x0 is running.

`ZX0_DEBUG=on` prints one line per device that connects (on stderr): whether it came directly or over public relays, whether it proved the PIN, and whether it was let in or waits for your decision. It shows short hashes only, never numbers or PINs.

### requests (public PIN)

Share a public PIN openly — anyone can message you without knowing your number.
First reply creates a dedicated private channel automatically.

```bash
c0x0 pin new --public --label "open"  # create a public PIN to share
c0x0 requests                         # list incoming requests
c0x0 approve <shortKey> "message"     # reply and convert to private chat
```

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
c0x0 web              # open browser UI at localhost:3000
c0x0 web --port 8080
c0x0 web --lan        # also reachable from other devices on your network (trusted networks only)
c0x0 web --no-open
```

Starts a local web server with a chat interface. Open the full URL printed by the command; its `#session=` fragment authenticates the WebSocket and is removed from the address bar after loading. `--lan` accepts only that session plus an exact local-network origin, so do not reuse a token-free bookmark. Anyone on the same network who gets the session link can read and send your messages, so use `--lan` only on a network you trust (not public or shared Wi-Fi).

---

## how it works

```
your number:  0x0-816-8172-8198   (generated locally, never sent anywhere)
your PIN:     a3f9                (you create and revoke it)

connection:   sha256("0x0:{number}:{pin}:0x0-v1-2026") → Hyperswarm topic
transport:    Hyperswarm (DHT-based P2P, Noise protocol)
storage:      ~/.0x0/ (local only)
```

No accounts. No servers. No registration. Messages route peer-to-peer via [Hyperswarm](https://github.com/holepunchto/hyperswarm).

---

## address format

```
https://0x0.contact/a#0x0-816-8172-8198/a3f9
```

Share as a link, QR code, or copy-paste. The other person adds it as a contact and connects directly. The number and PIN ride in the URL fragment (after `#`), which browsers never send to a server; opening the link shows the address and opens the 0x0 app where it is installed.

The older form `0x0://0x0-816-8172-8198/a3f9` is still accepted everywhere an address is expected (CLI arguments, MCP `to`, the web UI). MCP results and `setup --json` also return it as `legacy_address`, for 0x0 clients released before the link form.

---

## data

Everything lives in `~/.0x0/`:

```
~/.0x0/
├── identity.json       # your number
├── pins.json           # your PINs
├── contacts.json       # saved contacts
├── queue.jsonl         # offline message queue (TTL: 72h)
├── trust.json          # the device each chat is tied to
├── messages/           # message history of your PINs
└── contact-messages/   # message history of your contacts
```

Delete `~/.0x0/` to erase all traces.

---

## mobile

Android app available on Google Play. iOS coming soon.
The CLI and mobile apps are fully compatible — same number, same PINs, same P2P network.

[0x0.contact](https://0x0.contact)

---

## license

MIT
