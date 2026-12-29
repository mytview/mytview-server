---
title: Share links
description: Public links for single videos, with an expiry, a view cap and an optional password, and what the public viewer supports.
sidebar: { order: 8 }
---

Any signed-in person can create a public link for a video they can see, from the **Share** button on
its page. The link needs no account and bypasses channel privacy for that one video only.

Options: expiry of 1 hour, 24 hours, 7 days (default), 30 days or never; a view cap of 1, 5 or
unlimited; and an optional password. Views are counted per browser (a cookie), so refreshing, seeking
and link-preview bots do not consume them, and someone already watching is never cut off when the cap
is reached.

The public viewer shows the full page: title, description, artwork, the live transcode fallback if the
device needs it, and the video's subtitles.

The page names MytView and links to mytview.com, for the person who received the link and wonders what
it is. The link is sent without a referrer, so the site learns neither your server's address nor the
link that was open.

## Preview cards

Links posted into chat apps get a proper preview card. Its picture follows the kind of video: the
poster for a film, the show's poster for an episode, and the video's own thumbnail for a creator video.

## A password

With a password, the link alone is not enough to watch. Whoever opens it sees what the link is (the
title, the channel or show it is from and its picture) and a password form. A chat app's preview card
shows the same title and picture. The video, its description and its subtitles stay closed until the
password is entered, and no view is counted before that. Entering it unlocks that browser only. After
five wrong tries in a row the form waits 15 minutes.

A password needs at least 4 characters. It is shown once, when the link is made: send it some other
way than you send the link. The server keeps only a hash of it and cannot show it again, so if it is
lost, revoke the link and make a new one.

## Managing your links

**Avatar menu → Public links** lists your links with their expiry and views, marks the ones that ask
for a password, and lets you revoke them; expired ones are cleaned up automatically. Links created by a
deactivated account stop working until it is reactivated.

## On iPhone and iPad

One tap on the share button of a video's page makes the link, with 7 days and any number of views, and
opens the system share sheet on it. Sharing the same video again hands out the same link, and a link
that you made and then did not send anywhere is removed again.

For another expiry, a view cap or a password, choose **Link Options…** in the share sheet, or touch
and hold the share button and choose **Link options…**. On iOS 26.0 to 26.4 that second way is a
**…** button beside the share button. The password field appears only when the server supports it. An app from before this change shows the options first and the share
sheet after them.

**Settings → Share links** lists your links and revokes them. With an older server the app opens the
web page instead.

## What cannot be shared

A video that reaches you from another server through [federation](/docs/configuration/federation/)
cannot be shared with a link: the file belongs to the other household, which agreed to share it with
your accounts, not with the public. The Share button does not appear on those videos.
