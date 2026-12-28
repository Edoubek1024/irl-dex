'use strict';

// Everything that talks to Firebase. The SDK is only downloaded when someone uses an account.
const cloud = (() => {
  const SDK = 'https://www.gstatic.com/firebasejs/13.4.0/firebase-';
  const config = window.FIREBASE_CONFIG;
  let ready = null, A, F, auth, db, stopMarks = null;

  const MESSAGES = {
    'auth/invalid-credential': 'That email and password don’t match an account.',
    'auth/wrong-password': 'That email and password don’t match an account.',
    'auth/user-not-found': 'That email and password don’t match an account.',
    'auth/email-already-in-use': 'There’s already an account with that email. Try signing in.',
    'auth/invalid-email': 'That email address doesn’t look right.',
    'auth/missing-email': 'Enter your email address first.',
    'auth/missing-password': 'Enter a password.',
    'auth/weak-password': 'Use a longer password, at least 6 characters.',
    'auth/too-many-requests': 'Too many tries. Wait a few minutes and try again.',
    'auth/network-request-failed': 'Couldn’t reach the account service. Check your connection.',
    'auth/popup-blocked': 'Your browser blocked the Google window. Allow pop-ups and try again.',
    'auth/popup-closed-by-user': 'Google sign-in was closed before it finished.',
    'auth/cancelled-popup-request': 'Google sign-in was closed before it finished.',
    'auth/operation-not-allowed': 'This way of signing in isn’t turned on in Firebase yet.',
    'auth/unauthorized-domain': 'This web address isn’t on the Firebase project’s authorized domains list.',
    'auth/requires-recent-login': 'For safety, sign out and back in, then delete your account straight away.',
    'permission-denied': 'The database refused that. Check that the Firestore rules are published.',
    'unavailable': 'Couldn’t reach your account’s data. Check your connection.',
  };
  const explain = e => e.explained ? e : new Error(MESSAGES[e.code] || `Something went wrong with your account (${e.code || e.message}).`);
  const guard = fn => async (...args) => { try { return await fn(...args); } catch (e) { throw explain(e); } };

  // Loads Firebase and returns whoever is still signed in, or null.
  function init() {
    ready ??= (async () => {
      let app;
      try { [app, A, F] = await Promise.all(['app', 'auth', 'firestore'].map(m => import(`${SDK}${m}.js`))); }
      catch { throw Object.assign(new Error('Couldn’t load the account service. Check your connection and reload the page.'), { explained: true }); }
      const { emulators, ...options } = config; // emulators is only set when testing
      const instance = app.initializeApp(options);
      auth = A.getAuth(instance);
      db = F.getFirestore(instance);
      if (emulators) {
        A.connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
        F.connectFirestoreEmulator(db, '127.0.0.1', 8080);
      }
      await auth.authStateReady();
    })();
    return ready.then(() => auth.currentUser, e => { ready = null; throw e; });
  }

  const profileRef = () => F.doc(db, 'users', auth.currentUser.uid);
  const entryRef = () => F.doc(db, 'leaderboard', auth.currentUser.uid);
  const marksRef = () => F.collection(db, 'users', auth.currentUser.uid, 'marks');
  const clean = mark => JSON.parse(JSON.stringify(mark)); // Firestore rejects undefined

  // Loads the profile and marks, then keeps calling onMarks as they change on any device.
  async function open(onMarks, onError) {
    close();
    const profile = await F.getDocFromServer(profileRef());
    const marks = await new Promise((resolve, reject) => {
      let first = true;
      stopMarks = F.onSnapshot(marksRef(), { includeMetadataChanges: true }, snap => {
        if (first && snap.metadata.fromCache) return; // wait for the server's copy
        const all = Object.fromEntries(snap.docs.map(d => [d.id, d.data()]));
        if (first) { first = false; resolve(all); } else onMarks(all, snap.metadata.hasPendingWrites);
      }, e => { if (first) reject(e); else onError(explain(e)); });
    });
    return { inat: profile.data()?.inat || null, marks };
  }

  function close() { stopMarks?.(); stopMarks = null; }

  async function inBatches(items, add) {
    for (let i = 0; i < items.length; i += 400) { // Firestore allows 500 writes per batch
      const batch = F.writeBatch(db);
      for (const item of items.slice(i, i + 400)) add(batch, item);
      await batch.commit();
    }
  }

  return {
    configured: !!config,
    init, open: guard(open), close,
    signIn: guard(async (email, password) => (await A.signInWithEmailAndPassword(auth, email, password)).user),
    signUp: guard(async (email, password) => (await A.createUserWithEmailAndPassword(auth, email, password)).user),
    google: guard(async () => (await A.signInWithPopup(auth, new A.GoogleAuthProvider())).user),
    resetPassword: guard(email => A.sendPasswordResetEmail(auth, email)),
    signOut: guard(async () => { await init(); close(); await A.signOut(auth); }),
    // Also catches being signed out in another tab.
    onSignedOut(callback) { A.onAuthStateChanged(auth, user => { if (!user) callback(); }); },
    // The dex can be in use before Firebase has loaded, so writes wait for it.
    saveInat: guard(async inat => { await init(); await F.setDoc(profileRef(), { inat }); }),
    saveMark: guard(async (id, mark) => {
      await init();
      const ref = F.doc(marksRef(), String(id));
      return mark ? F.setDoc(ref, clean(mark)) : F.deleteDoc(ref);
    }),
    addMarks: guard(async marks => {
      await init();
      await inBatches(Object.entries(marks), (batch, [id, mark]) => batch.set(F.doc(marksRef(), id), clean(mark)));
    }),
    // The leaderboard. Having an entry is what makes someone public.
    myEntry: guard(async () => { await init(); return (await F.getDocFromServer(entryRef())).data() || null; }),
    saveEntry: guard(async entry => { await init(); await F.setDoc(entryRef(), entry); }),
    // Returns false if the entry has gone, so another device's opt-out isn't undone.
    updateEntry: guard(async entry => {
      await init();
      try { await F.updateDoc(entryRef(), entry); return true; }
      catch (e) { if (e.code === 'not-found') return false; throw e; }
    }),
    removeEntry: guard(async () => { await init(); await F.deleteDoc(entryRef()); }),
    // The best 100 by one score, how many people beat `mine`, and how many there are.
    leaders: guard(async (field, mine) => {
      await init();
      const all = F.collection(db, 'leaderboard');
      const count = async q => (await F.getCountFromServer(q)).data().count;
      const [top, above, total] = await Promise.all([
        F.getDocsFromServer(F.query(all, F.orderBy(field, 'desc'), F.limit(100))),
        mine == null ? null : count(F.query(all, F.where(field, '>', mine))),
        count(all),
      ]);
      return { top: top.docs.map(d => ({ uid: d.id, ...d.data() })), above, total };
    }),
    deleteAccount: guard(async () => {
      await init();
      // Firebase refuses to delete a stale sign-in, so check before removing any data.
      const age = Date.now() - new Date(auth.currentUser.metadata.lastSignInTime);
      if (age > 4 * 60 * 1000) throw { code: 'auth/requires-recent-login' };
      close();
      const entry = await F.getDocFromServer(entryRef()).catch(e => { if (e.code !== 'permission-denied') throw e; }); // refused if the rules predate the leaderboard
      if (entry?.exists()) await F.deleteDoc(entryRef());
      const { docs } = await F.getDocsFromServer(marksRef());
      await inBatches(docs, (batch, d) => batch.delete(d.ref));
      await F.deleteDoc(profileRef());
      await A.deleteUser(auth.currentUser);
    }),
  };
})();
