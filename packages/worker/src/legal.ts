/**
 * The pages behind the "Terms" and "Privacy" links on the sign-up form. YOU run this server, so these are YOUR texts:
 * replace them with what applies in your organisation and country before you invite people. A short, honest default
 * is here so that the links are never empty. Format: "# " starts a heading, "- " a list item, an empty line a paragraph.
 */
export const TERMS = `# Who runs this
This server is run by {{entity}}, not by the makers of the software. Questions go to {{email}}.

# Using it
Use it for lawful purposes. Do not send spam, malware or other people's secrets. What your AI assistant sends under your account counts as sent by you.

# No warranty
The software is provided under the Apache License 2.0, without warranties of any kind. The person who runs this server decides about availability, backups and access.`;
export const PRIVACY = `# What is stored
Your email address, your username, a one-way hash of your password, your settings, your contacts, and the messages you and your assistant send and receive. Sign-in records and an activity log are kept for security.

# Where
On this server, run by {{entity}}. Nothing is sent to the makers of the software.

# Who can read it
You and the people you write to, inside the app. Whoever runs this server has access to its database.

# Your choices
You can download your data and delete your account under Settings. For anything else write to {{email}}.

# Cookies
One cookie keeps you signed in. There is no advertising and no tracking.`;
