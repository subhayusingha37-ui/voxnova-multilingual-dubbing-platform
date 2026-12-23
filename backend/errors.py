# backend/errors.py
# One error type for the whole API. app.py turns it into JSON:
#   { "error": "...", "code": "...", "issues": [...] }
# The front end reads "code" to tell a lock from a warning, and "issues"
# to list the lines that block an approval.


class ApiError(Exception):
    def __init__(self, message, status=400, code=None, issues=None):
        super().__init__(message)
        self.message = message
        self.status = status
        self.code = code
        self.issues = issues

    def to_dict(self):
        body = {"error": self.message}
        if self.code:
            body["code"] = self.code
        if self.issues is not None:
            body["issues"] = self.issues
        return body
