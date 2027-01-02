# See what your children are doing

Check on a child while it works, and step in when it is stuck. Its report arrives by itself.

## Watch the Agents panel

While children run, the Agents panel above the editor shows how many there are and how long they have been running. Press **Alt+Shift+S** to see the current step of up to two children and how long it has taken. You also see how much room each child has used for its conversation.

## Open `/subagents`

Type `/subagents` or press **Alt+S** to see the children that your session launched and to act on them. The bottom line shows which keys to press. You can change both shortcuts under [Keybindings](reference/settings.md#keybindings).

| Tab | What you can do |
| --- | --- |
| **Running** | See a child's current step and settings, or [stop it](#stop-a-child) |
| **Completed** | See how a child ended, or send it a follow-up message |
| **Agents** | Read an agent, or switch it off or on in its file |
| **Orchestrator** | [Make the parent delegate everything](orchestrator-mode.md), or turn that off |

## Stop a child

Stop a child when it is on the wrong track or you no longer need its report. Do not use **Escape** in the parent for this, because it can leave children running.

1. Click **[x]** at the end of the child's row in the Agents panel. You can also select the child on the **Running** tab of `/subagents` and press **k**.
2. If you like, type the reason, such as "wrong branch".
3. To keep the parent from replying now, press **Tab** to choose **Don't wake**.
4. Press **Enter**. To keep the child running, press **Escape** instead.

The parent always learns that you stopped the child, and is told not to launch it again unless you ask. With **Don't wake**, it reads this when you send your next message. If the parent is waiting for the child, you cannot choose: it continues right away.

If you see no **[x]**, press **Alt+Shift+S** to open the panel. Pi's `regular` terminal mode has no **[x]**, because it takes no clicks.

## Ask the parent

The parent can tell you more than the panel shows. Its answers can contain secrets from the child's commands and files, and so can alerts and exported files. Check them before you share them.

Ask in your own words:

- "What is auth-builder doing right now?"
- "Show me the last 20 steps of auth-builder."
- "Read the output of auth-builder's background job."
- "What are the children of auth-builder doing?"

## Study a long run

Reading a long run leaves the parent less room for its own work. Have another child read it instead:

```text
Export the transcript of auth-builder. Then launch a scout to read the file and find out why auth-builder changed the login test.
```

The file leaves out the model's thinking and shortens long output. If you need it later, copy it at once, because pi-subagents deletes it when your session ends, or sooner.

## Get an alert about a stuck child

You and the parent get an alert in your session when a child does one of these things:

- It repeats the same step and gets the same result, or an error, every time.
- It runs a command that prints nothing for 10 minutes.
- It waits for 10 minutes with only background jobs left. This alert says `parked`.
- It has an `idle-timeout` and no longer reacts to it. This alert says `no sign of life`.

An alert does not stop the child. After `no sign of life`, the child is stopped later if it stays silent ([When a child is frozen](limits.md#when-a-child-is-frozen)). In the other cases, the parent decides whether to wait, redirect the child, or stop it. To redirect it yourself, use [Talk to a running child](messaging.md).

A parent that waits for its child (`async: false`) gets no alerts during the wait. Use [Limit a child's time and context](limits.md) so that a stuck child cannot hold up the parent forever.

### Allow longer silence

A long build can print nothing and still be fine. If an agent runs such commands, raise the time in its definition, here to 30 minutes:

```yaml
idle-alert: 1800
```

Write `off` to get no alerts about silence or waiting from that agent. The alert `no sign of life` still comes, because it announces that the child will be stopped.
