/* Starts the app: checks the session, then signs in or loads data. */
var _closeModal = window.closeModal;
window.closeModal = function () {
  _closeModal();
  if (deferredRender) {
    deferredRender = false;
    render();
  }
};
// ask quietly first (always 200), so opening the CRM while signed out does not log a 401 in the console
req('GET', '/auth/session')
  .then(function (s) {
    if (!s || !s.signedIn) throw new Error('Signed out');
    return req('GET', '/auth/me');
  })
  .then(function (r) {
    afterAuth(r.stage);
  })
  .catch(function () {
    loginScreen();
  });
