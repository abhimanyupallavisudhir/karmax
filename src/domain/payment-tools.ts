/**
 * What agents are told of paying (the `list_payments` and `request_spend`
 * tools), shared by the in-turn tools and the platform MCP server.
 */
/** The cards a task may pay with, and whose each is (wiki features/personal-items § Cards). */
export const LIST_PAYMENTS_DESCRIPTION = 'List the payment cards this task may pay with, in the order request_spend picks them, each with its owner (the organization, a project, or a person — you: true when it is the person this task acts for), limit, what is spent and what is left. Never card numbers.';
export const REQUEST_SPEND_DESCRIPTION = 'Reserve authorization to pay with a card this task may use. Amount in the smallest unit of the card\'s currency (cents for USD, whole yen for JPY; the task\'s payment context gives each scale). Without card_name the first card list_payments shows pays: the task\'s person\'s own card, then the project\'s, then the organization\'s. Another person\'s card pays only when named (or nothing else fits), and every payment with it asks that person (or their authorized agent) first, within its limit. Returns granted, needs_approval, needs_funding, or denied. If not granted, stop and report — the human will raise the card limit or approve, then you can retry. One waiting for approval stays open in front of them: never request it again; withdraw it with withdraw_ask if no longer needed.';
