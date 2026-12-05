import AuthenticationServices
import SeneschalCore
import SwiftUI

/// Shown when the harness is behind Cloudflare Access and the app has no session. Sign-in happens in the system sheet,
/// with the person's own identity provider; the app never sees a password.
struct SignInView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.webAuthenticationSession) private var webAuthenticationSession
    @State private var working = false

    var body: some View {
        VStack(spacing: 18) {
            Image(systemName: "person.badge.key").font(.system(size: 44)).foregroundStyle(Theme.accent)
            Text("Sign in to your harness").font(.title2.weight(.semibold))
            Text("\(app.signIn?.baseURL.host ?? "This harness") is protected by Cloudflare Access. Sign in the way you do for the web console; the app keeps the session in the Keychain until it ends.")
                .multilineTextAlignment(.center).foregroundStyle(.secondary).frame(maxWidth: 400)
            Button(action: signIn) {
                Label("Sign in with Cloudflare Access", systemImage: "arrow.up.forward.app").padding(.horizontal, 6)
            }
            .buttonStyle(.borderedProminent).controlSize(.large).disabled(working || app.signIn == nil)
            if working { ProgressView().controlSize(.small) }
            if let error = app.signInError {
                Label(error, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.red).font(.callout)
                    .multilineTextAlignment(.center).frame(maxWidth: 420)
            }
            Button("Use a different harness") { app.disconnect() }.buttonStyle(.borderless).font(.callout)
        }
        .padding(32)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func signIn() {
        guard let attempt = app.signIn else { return }
        working = true
        Task {
            defer { working = false }
            do {
                let callback = try await webAuthenticationSession.authenticate(using: attempt.url, callbackURLScheme: AccessSignIn.callbackScheme)
                await app.completeSignIn(callback: callback)
            } catch let error as ASWebAuthenticationSessionError where error.code == .canceledLogin {
                app.signInFailed(nil)
            } catch {
                app.signInFailed("The sign-in window could not be opened. Try again.")
            }
        }
    }
}
