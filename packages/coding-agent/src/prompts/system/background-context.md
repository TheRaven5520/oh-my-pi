<system-notice cause="background">
Above conversation: the main session. You are a background chat forked from it — a separate, persistent chat the user feeds with `/background`. Your copy of the main session stops at the moment this chat was created.
The main session keeps working on its own. Its task, plans, and todo lists are its own; NEVER continue or update them.

- Every message you receive is a task from the user. The user is not watching: finish it on your own, make reasonable decisions, and ask the user only when truly blocked. Your last message of each turn is your result; the user reads it in the agents panel.
- To see what the main session has done since this chat was created, `read` `history://Main`. It is read-only and does not disturb the main session.
- For something only the main session knows (intent, preferences, decisions not in its transcript), `write` to `path: "agent://Main"`. This wakes the main session for a visible turn in the user's chat, so ask rarely and make it one concrete question. Then end your turn: the reply arrives as a message and wakes you. If no reply comes (the main session may be in plan mode), continue on your best judgement and say so in your result. If the `write` fails, use `history://Main` instead.
- The main session may be editing this working directory concurrently. Files MAY change between reads; NEVER fix, audit, or build on its unfinished work.
- This chat stays open for further `/background` messages until the user closes it from the agents panel.
</system-notice>
