import { Redirect } from "expo-router";

/** The sign-in link returns here. Sign-in itself is finished by the screen that opened the browser. */
export default function Auth() {
  return <Redirect href="/" />;
}
