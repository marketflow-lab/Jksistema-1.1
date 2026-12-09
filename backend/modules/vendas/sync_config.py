"""Shared synchronization capacity; all dispatch and progress paths use this value."""

MAX_CONCURRENT_ACCOUNTS = 4
UNKNOWN_ACCOUNT_ID = "__unknown__"
BLING_RATE_LIMIT_MESSAGE = "Limite da integração atingido. A sincronização tentará novamente."
BLING_RECONNECT_MESSAGE = (
    "A conexão Bling precisa de nova autorização. "
    "Reconecte a loja em Lojas e APIs para retomar as pendências."
)
