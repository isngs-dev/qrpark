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
| 2 | Scan a ticket, Take payment, Card on terminal | "Waiting for the payment on the terminal…", with the terminal's name and the amount |
| 3 | Watch the screen | **?** Paystack's app comes to the front by itself, or it must be opened by hand |
| 4 | Pay, then come back to our app | **Paid on terminal**, a few seconds after coming back. Never on the terminal's word alone |
| 5 | New ticket: leave it unpaid 60 seconds, then Cancel payment while the request is on Paystack's screen | "Cancel it on the terminal first", nothing changed |
| 6 | Clear it on the terminal, Cancel payment again | "Terminal payment cancelled". **?** What Paystack's app shows, and whether the request can still be paid |
| 7 | New ticket: let the card be declined | **?** What Paystack's app shows. Ours keeps waiting; it must not say Paid or take cash by itself |
| 8 | New ticket: turn the terminal's internet off before the request arrives, then on | "The terminal has not received it", then Send again: the same payment, one request in the dashboard |
| 9 | New ticket: swipe our app away while waiting, open it again | The same waiting screen, then Paid if it was paid |
| 10 | Finance in the portal | Every payment once, under Card terminal |
