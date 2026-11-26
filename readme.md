# Destek

destek in a nutshell:
- a node web service with perhaps 10 endpoints.
- backed by one sqlite db per day, plus one for storing responders.
- auth tokens for append (lowest level access, just push data), read and write.
- read and write give access to a web UI for making queries.
- queries have a simple mode and then full SQL.
- responders are sequences of http calls that can use queries and previous results as inputs
- responders are triggered by logs or cron.
