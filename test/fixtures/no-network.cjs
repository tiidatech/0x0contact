// Test only (node --require): makes udx-native fail the way a managed sandbox does, with EPERM
// from the native code. NETINIT_FAIL=interfaces: watching network interfaces is not permitted
// (no netlink socket). NETINIT_FAIL=udp: creating a UDP socket is not permitted either.
const { createRequire } = require('module')
const binding = createRequire(require.resolve('dht-rpc'))('udx-native/binding')
const eperm = () => Object.assign(new Error('operation not permitted'), { code: 'EPERM' })
const fail = (process.env.NETINIT_FAIL || 'interfaces').split(',')
if (fail.includes('interfaces')) binding.udx_napi_interface_event_init = () => { throw eperm() }
if (fail.includes('udp')) binding.udx_napi_socket_init = () => { throw eperm() }
