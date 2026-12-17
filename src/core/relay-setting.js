// ZX0_RELAY=wss://host#password: reach the network through a relay (`c0x0 relay`), for places that
// block UDP. Unset: never.
export const relayUrl = () => process.env.ZX0_RELAY || null
