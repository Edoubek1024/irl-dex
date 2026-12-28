# IRL Dex

A field guide to every species posted to iNaturalist. Seek is the scanner; this app shows what you've found.

1. Open https://edoubek1024.github.io/irl-dex/, or open `index.html` from this folder. There is nothing to install.
2. Continue as a guest or use an account, then enter an iNaturalist username or choose **Continue without iNaturalist**. You can link or unlink one later in Settings. Use **Region** above the list to turn the dex into a place's 100 most common species.
3. If you linked iNaturalist: in Seek, sign in with that iNaturalist account and post your sightings. Then press **Check for new**.

## Statuses

The dex opens on **Found**, which is everything confirmed and not confirmed.

- **Confirmed:** at least one of your iNaturalist posts of it is Research Grade, or you confirmed it with cheat mode.
- **Not confirmed:** every other find: posted but not Research Grade, or only marked as found in this app.
- **Missing:** everything else.

**Cheat mode** is in Settings. Look up a creature there to mark it as found and confirmed without posting it.

**Leaderboard** shows the top 100 people and your own rank, for all species or animals only. You're only listed if you have an account and turn it on in Settings, under a name you choose; turning it off deletes your entry. It ranks by Research Grade species, then by species found, and cheats don't count. Scores come from each person's browser and usernames aren't verified, so treat it as an honor system.

**Photos** in Settings switches between your own iNaturalist photos and the general ones. It is saved per browser.

## Good to know

- Species numbers are iNaturalist's own ID numbers, so they have gaps.
- The arrow beside the sort flips it: common or rare first, A to Z or Z to A, low or high numbers first.
- Most common first stops at 10,000 species because of an iNaturalist limit. Sorting by name or number goes through all of them.
- Species nobody has posted to iNaturalist aren't listed or counted.
- The nearby percentage needs your location. It is rounded to about 11 km, saved in this browser, and sent only to iNaturalist.
- iNaturalist can't sort by name, so sorting by name uses the index in `az/`. It is a snapshot; `tools/build-az.js` explains how to refresh it.
- With a region set, every tab and search covers only the 100 species with the most Research Grade sightings there, whoever saw them. Picking a type gives the 100 most common of that type.
- Guest marks are saved only in the browser you made them in. Clearing its site data deletes them.
- Account marks are saved in Firestore and sync between devices. The browser keeps a copy so the dex opens right away; signing out removes it.
- Only public data is read, and marks are never sent to iNaturalist.

## Turning on accounts (Firebase)

1. In the [Firebase console](https://console.firebase.google.com), create a project and add a **Web app** to it.
2. **Authentication > Sign-in method:** enable Email/Password, and Google if you want it.
3. **Firestore Database:** create a database in production mode.
4. Paste the web app's config into `firebase-config.js`.
5. Paste `firestore.rules` into **Firestore Database > Rules** and publish it. This is what keeps each person's data private, so do it before anyone signs up, and again whenever that file changes.
6. **Authentication > Settings > Authorized domains:** add `edoubek1024.github.io`.
7. Commit and push. GitHub Pages republishes the site from the `main` branch.
