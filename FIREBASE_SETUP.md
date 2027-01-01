# Firebase Setup Guide for Ivy's Recipes

Recipes, folders and meal plans are stored in Firebase Realtime Database. Ivy signs in with
Firebase Authentication, and the database rules below make sure only that account can change things.
Visitors can look at everything and suggest new recipes.

The Firebase console changes from time to time, so menu names may differ slightly.

## 1. Create Ivy's login

1. Open the [Firebase console](https://console.firebase.google.com) and choose the **ivys-recipes** project
2. Go to **Authentication** (under **Build**) and click **Get started** if you see it
3. On the **Sign-in method** tab, choose **Email/Password**, turn on the first switch and save
4. On the **Users** tab, click **Add user** and enter Ivy's email and a new password.
   Don't reuse the old app password: it was public
5. Copy the **User UID** shown next to the new user
6. Optional: under **Settings > User actions**, turn off account creation (sign-up)

## 2. Sign in to the app

Open the app on each of Ivy's devices, choose **Sign In** in the ⋯ menu and sign in.
Do this before step 3. A device that isn't signed in can't save changes once the rules are on.

## 3. Turn on the database rules

1. In the app, use **Export Recipes** to make a backup
2. In the Firebase console, go to **Realtime Database** (under **Build**) and open the **Rules** tab
3. Copy the current rules somewhere safe, in case you need to go back
4. Replace everything with the rules below
5. Replace `PASTE-IVYS-USER-UID-HERE` with the User UID from step 1. It appears **three times**. Keep the quotes around it
6. Click **Publish**

```json
{
  "rules": {
    "recipes": {
      ".read": true,
      ".write": "auth != null && auth.uid === 'PASTE-IVYS-USER-UID-HERE'",
      "$recipeId": {
        ".write": "!data.exists() && newData.exists() && newData.child('isSuggestion').val() === true && newData.child('id').val() === $recipeId && $recipeId.matches(/^[a-z0-9]+$/) && newData.child('title').isString() && newData.child('title').val().length <= 200",
        ".validate": "newData.hasChildren(['title', 'createdAt'])"
      }
    },
    "folders": {
      ".read": true,
      ".write": "auth != null && auth.uid === 'PASTE-IVYS-USER-UID-HERE'",
      "$folderId": {
        ".write": "!data.exists() && newData.child('name').val() === 'Suggested Recipes' && newData.child('id').val() === $folderId && $folderId.matches(/^[a-z0-9]+$/)",
        ".validate": "newData.hasChildren(['name', 'createdAt'])"
      }
    },
    "mealPlans": {
      ".read": true,
      ".write": "auth != null && auth.uid === 'PASTE-IVYS-USER-UID-HERE'"
    }
  }
}
```

What they do:

- Anyone can read recipes, folders and meal plans
- Only Ivy's account can add, change or delete them
- Anyone can add a **new** recipe marked as a suggestion. They can't change or delete anything that exists

## 4. Close old photo storage

Photos are now saved inside each recipe, so nothing needs to upload to Firebase Storage any more.
If **Storage** is set up in the project, open its **Rules** tab and publish:

```
rules_version = '2';

service firebase.storage {
  match /b/{bucket}/o {
    match /{allPaths=**} {
      allow read: if true;
      allow write: if false;
    }
  }
}
```

## 5. Check it works

1. Signed in as Ivy: add a test recipe, edit it and delete it. You should see "synced to cloud"
2. In a private window, choose "Nope, just visiting" and suggest a recipe. It should appear for Ivy
3. Delete the suggestion as Ivy

## Troubleshooting

- **"Signing in hasn't been set up yet"**: Email/Password isn't turned on (step 1.3)
- **"This account isn't allowed to change recipes"**: the UID in the rules doesn't match Ivy's User UID
- **Changes are "on this device for now"**: the app is offline or not signed in. They're sent once it is
- **Forgotten password**: use **Forgot password?** on the sign-in screen, or reset it from the **Users** tab

The `apiKey` in `app.js` is not a secret. It only identifies the project; the rules are what protect the data.
