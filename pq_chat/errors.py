
class PQChatError(Exception):
    pass


class AuthenticationError(PQChatError):
    pass


class DecryptError(PQChatError):
    pass


class ProtocolError(PQChatError):
    pass
