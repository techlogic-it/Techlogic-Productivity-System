# First customer email (template)

**Subject:** Productivity monitoring: some activity was not recorded, and what we are doing about it

---

Hi [first name],

We found problems in our Windows monitoring agent that meant some of [company]'s activity was not recorded over the last few weeks. I want to explain what happened, what is missing for you, and what we are doing about it.

**What went wrong**

In certain situations the agent on a PC stopped recording without showing any error:

- when a laptop started before its Wi-Fi or VPN had connected
- after a reinstall or repair, which could stop a person being monitored
- when the company had used all its licences, new people were not recorded and nobody was told
- on networks that use a proxy server
- on screens with display scaling, screenshots only showed part of the screen
- a laptop lid closed overnight could be counted as working time

None of this exposed any data. The effect was missing or inaccurate records.

**What is missing for [company]**

From [start date] to [end date]:

- [N] of [M] people have days with no recorded activity: [names and dates, or "see the attached report"]
- [N] PCs have not been seen for more than 2 days: [PC names]
- [N] people are not being monitored because [the licence limit was reached / they were removed but are still using the PC]: [names]
- [N] PCs are running an older version of the agent

We cannot recover activity that was never recorded. Activity recorded but not yet uploaded will upload automatically after the update.

**What we are doing**

- **Release 1, [date]:** fixes the problems above, so the agent keeps recording through network problems, reinstalls and proxies, and the portal now tells you when someone is not being monitored.
- **Release 2, [date]:** health monitoring for every PC, alerts when a PC stops reporting, and automatic agent updates.

**What we need from you**

- [Install the updated agent on the PCs listed, using the installer in the portal under Devices / We will update the agent for you on [date]]
- [Free a licence or ask us for more seats, so these people can be monitored: names]
- [Confirm whether these people should be monitored: names]
- [Ask your IT team to allow [backend host] through the proxy]

If anything in the report looks wrong (for example, someone was on leave), let me know and I will correct it.

I will send you a short update every [day] until Release 2 is in place. If you have questions in the meantime, reply to this email or call me on [phone].

Sorry for the disruption. We have changed how we test the agent so this does not happen again.

[Name]
[Role], Techlogic
[Email] | [Phone]
