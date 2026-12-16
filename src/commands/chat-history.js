import * as contactsStore from '../storage/contacts.js'
import * as messagesStore from '../storage/messages.js'
import * as pinsStore from '../storage/pins.js'

// An address typed on the command line is one of my own PINs only when the number is mine too:
// someone else's PIN can have the same value (ADR 0012). History goes to my PIN, else to the
// saved contact with that address, else nowhere.
export function openChatHistory(identity, theirNumber, pin) {
  const localPin = theirNumber === identity.number ? pinsStore.findByValue(pin) : null
  const contact = localPin
    ? null
    : contactsStore.loadAll().find(c => c.theirNumber === theirNumber && c.theirPin === pin)
  return {
    localPin,
    kept: !!(localPin || contact),
    append(message) {
      if (localPin) messagesStore.append(localPin.value, message)
      else if (contact) messagesStore.appendContact(contact.id, message)
    },
    list() {
      if (localPin) return messagesStore.list(localPin.value)
      return contact ? messagesStore.listContact(contact.id) : []
    }
  }
}
