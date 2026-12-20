import * as contactsStore from '../storage/contacts.js'
import * as messagesStore from '../storage/messages.js'
import * as pinsStore from '../storage/pins.js'

// An address typed on the command line is one of my own PINs only when the number is mine too:
// someone else's PIN can have the same value (ADR 0012). History goes to my PIN, else to the
// saved contact with that address, else nowhere.
export function openChatHistory(identity, theirNumber, pin) {
  const localPin = theirNumber === identity.number ? pinsStore.findByValue(pin) : null
  // Looked up again until there is one: on a first chat or pipe to an address, the contact is
  // made only once their device connects, and what is said from then on is kept with it.
  let contact = null
  const found = () => {
    if (!localPin && !contact) contact = contactsStore.loadAll().find(c => c.theirNumber === theirNumber && c.theirPin === pin) ?? null
    return contact
  }
  found()
  return {
    localPin,
    get kept() { return !!(localPin || found()) },
    append(message) {
      if (localPin) messagesStore.append(localPin.value, message)
      else if (found()) messagesStore.appendContact(found().id, message)
    },
    list() {
      if (localPin) return messagesStore.list(localPin.value)
      return found() ? messagesStore.listContact(contact.id) : []
    }
  }
}
