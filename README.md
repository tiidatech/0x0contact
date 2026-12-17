# 0x0 public relay test

An experiment: could 0x0 work from a place without UDP, over public Nostr relays, with nothing to set up? This is not 0x0 itself and changes nothing about your 0x0.

```
git clone --depth 1 -b experiment/public-relay-test https://github.com/tiidatech/0x0contact.git
cd 0x0contact
npm install
node test.mjs
```

Needs Node.js 22 or later.

Takes about 2.5 minutes. Two peers inside the one process send each other random data through up to five public relays (about 70 small events each). It reads and writes no files and prints no address or key. Uses `HTTPS_PROXY` when set. Please send back the part between the two lines.

People who run these relays can see your IP address and when the test ran, not what it sends.
