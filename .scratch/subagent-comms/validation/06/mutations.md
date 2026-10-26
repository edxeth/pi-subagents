# Ticket 06 deliberate mutations of src/runtime/message-budgets.ts (each reverted)

Command: `node --test test/runtime/message-budgets.test.ts` with PI_SUBAGENT_* unset.

## M1 duplicate check off
- mark.fingerprint === fingerprint &&
+ false &&
ℹ fail 1
ℹ pass 8
  ✖ keeps the same short answer to two different questions, and drops it repeated for one question within 10 s (46.895993ms)

## M2 pair check off
- if (fromSender.length >= PAIR_LETTERS_PER_TASK) return PAIR_DROP;
+ 
  ✖ continues a spent budget in a new process for a wrap-up or a resume without a task, and resets it on a resume with a new task (2350.447565ms)
  ✖ drops the ninth different message from one sender, sent slowly, and the sender's receipt names the pair budget (86.547623ms)
ℹ fail 3
ℹ pass 6
  ✖ keeps a spent budget across a reload and through runtime prompts, and resets it on the human's prompt (54.077082ms)

## M3 receiver letter count off
- if (spend.accepted.length >= RECEIVER_LETTERS_PER_TASK) return RECEIVER_LETTERS_DROP;
+ 
ℹ fail 1
ℹ pass 8
  ✖ stops four senders into one receiver at the receiver's 24 messages per task (3.406964ms)

## M4 bytes counted as characters
- const bytes = Buffer.byteLength(rendered, "utf8");
+ const bytes = rendered.length;
  ✖ counts the header: a body that fits the bytes left is dropped when its rendered message does not (1.862268ms)
  ✖ counts the rendered UTF-8 bytes of multibyte text from a long path, header included, against the receiver's 24 KiB (2.883359ms)
ℹ fail 2
ℹ pass 7

## M5 wake check off
- if (wakes && spend.wakes >= WAKES_PER_TASK) return WAKE_DROP;
+ 
  ✖ drops a request that would wake the idle receiver a fifth time, naming the wake budget; notes and steers still pass (35.687187ms)
ℹ fail 1
ℹ pass 8

## M6 wrap-up resets the task
- if (event.source !== "extension" && !wrapUp)
+ if (event.source !== "extension")
  ✖ continues a spent budget in a new process for a wrap-up or a resume without a task, and resets it on a resume with a new task (4084.70163ms)
ℹ fail 1
ℹ pass 8

## M7 runtime prompts reset the task
- if (event.source !== "extension" && !wrapUp)
+ if (!wrapUp)
ℹ fail 1
ℹ pass 8
  ✖ keeps a spent budget across a reload and through runtime prompts, and resets it on the human's prompt (60.584829ms)

## M8 duplicate window ignores reply_to
- JSON.stringify([letter.body, letter.replyTo ?? null])
+ JSON.stringify([letter.body])
ℹ fail 1
ℹ pass 8
  ✖ keeps the same short answer to two different questions, and drops it repeated for one question within 10 s (44.902079ms)

