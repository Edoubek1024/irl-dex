# IRL Dex

A field guide to every species on iNaturalist. Seek is the scanner; this app shows what you've found.

1. Open https://edoubek1024.github.io/irl-dex/, or open `index.html` from this folder. There is nothing to install.
2. Continue as a guest or use an account, then enter an iNaturalist username. Picking a region is optional.
3. In Seek, sign in with that iNaturalist account and post your sightings. Then press **Check for new**.

## Statuses

- **Confirmed:** posted, and iNaturalist rates it Research Grade. Species you cheat-confirm also count here.
- **Not confirmed:** posted but not Research Grade, or marked as found by hand in this app.
- **Missing:** everything else. Search for a species by name to mark it.

**Cheat mode** adds a button to each entry that confirms it without iNaturalist. Turning the mode off hides the button but keeps the marks. A real confirmation always replaces a mark.

## Good to know

- Species numbers are iNaturalist's own ID numbers, so they have gaps.
- "Most seen" stops at 10,000 species because of an iNaturalist limit. "Number" goes through all of them.
- With a region set, All and Missing list species with a confirmed sighting there.
- Guest marks are saved only in the browser you made them in. Clearing its site data deletes them.
- Account marks are saved in Firestore and sync between devices.
- Only public data is read, and marks are never sent to iNaturalist.

## Turning on accounts (Firebase)

1. In the [Firebase console](https://console.firebase.google.com), create a project and add a **Web app** to it.
2. **Authentication > Sign-in method:** enable Email/Password, and Google if you want it.
3. **Firestore Database:** create a database in production mode.
4. Paste the web app's config into `firebase-config.js`.
5. Paste `firestore.rules` into **Firestore Database > Rules** and publish it. This is what keeps each person's data private, so do it before anyone signs up.
6. **Authentication > Settings > Authorized domains:** add `edoubek1024.github.io`.
7. Commit and push. GitHub Pages republishes the site from the `main` branch.
