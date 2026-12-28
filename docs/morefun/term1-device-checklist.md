# TERM-1: checklist for the first try on a real terminal

Only with the owner's written go. Before it: the server runs TERM-1, the
terminal key is set, the booth has its terminal and the switch is on
(`docs/07-deploy-digitalocean.md` section 10d). The booth button must say
**TEST** or **LIVE** as expected before anything is tapped.

Our app and Paystack's app are on the same device. What we do not know yet is
marked **?**: write down what happens, exactly as the screens say it.

| # | Do | Expect |
|---|---|---|
| 1 | With our app in front, open the booth's terminal in the portal (Locations) | **?** Paystack still reports the terminal online and available while our app is in front. If it does not, the booth says "busy" or "offline" and no payment can start: stop here and tell the review room |
| 2 | **Do not pay yet.** Scan a ticket, Take payment, Card on terminal | Paystack's app opens by itself (TERM-2). **?** It shows this ticket's exact amount, and that it is for our request (its reference or the customer), not a new payment |
| 3 | Leave Paystack's app **without paying** | "Paystack's app closed without an answer", Open Paystack again, and Send to terminal. **?** Write down the text if it is another one. The ticket stays UNPAID |
| 4 | Only if step 2 was right: Open Paystack again, pay, come back | "Checking with Paystack…", then **Paid on terminal** a few seconds later. In the dashboard: the request is paid, and there is **one** payment. If our screen stays on waiting although the customer paid, stop: Paystack's app charged a payment of its own |
| 4b | New ticket: leave Paystack's app, wait 10 seconds, Send to terminal | The same request arrives by the push; one request in the dashboard |
| 5 | New ticket: leave it unpaid 60 seconds, then Cancel payment while the request is on Paystack's screen | "Cancel it on the terminal first", nothing changed |
| 6 | Clear it on the terminal, Cancel payment again | "Terminal payment cancelled". **?** What Paystack's app shows, and whether the request can still be paid |
| 7 | New ticket: let the card be declined | **?** What Paystack's app shows. Ours keeps waiting; it must not say Paid or take cash by itself |
| 8 | New ticket: leave Paystack's app, turn the terminal's internet off just after Send to terminal, then on | "The terminal has not received it", then Send again: the same payment, one request in the dashboard |
| 9 | New ticket: swipe our app away while waiting, open it again | The same waiting screen, then Paid if it was paid |
| 10 | Finance in the portal | Every payment once, under Card terminal |
