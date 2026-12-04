import Ionicons from "@expo/vector-icons/Ionicons";
import { DarkTheme, DefaultTheme, Stack, ThemeProvider, useRouter } from "expo-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import * as SplashScreen from "expo-splash-screen";
import { StatusBar } from "expo-status-bar";
import * as WebBrowser from "expo-web-browser";
import { useEffect, useState } from "react";
import { Pressable, View } from "react-native";
import { Button, Message } from "@/components/ui";
import { ApiError } from "@/lib/api";
import { SessionProvider, useSession } from "@/lib/session";
import { useTheme } from "@/lib/theme";

WebBrowser.maybeCompleteAuthSession();
void SplashScreen.preventAutoHideAsync();

export default function Root() {
  // Server answers like "not allowed" won't change by asking again.
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { staleTime: 30_000, retry: (n, e) => n < 2 && !(e instanceof ApiError && e.code !== "NETWORK" && e.code !== "INTERNAL") } } }));
  return (
    <QueryClientProvider client={client}>
      <SessionProvider>
        <Screens />
      </SessionProvider>
    </QueryClientProvider>
  );
}

function Close() {
  const { c } = useTheme();
  const router = useRouter();
  return (
    <Pressable accessibilityRole="button" accessibilityLabel="Close" hitSlop={12} onPress={() => (router.canGoBack() ? router.back() : router.replace("/"))} style={{ paddingHorizontal: 12 }}>
      <Ionicons name="close" size={25} color={c.text} />
    </Pressable>
  );
}

function Screens() {
  const { c, isDark } = useTheme();
  const { state, retry } = useSession();
  useEffect(() => {
    if (state.status !== "loading") void SplashScreen.hideAsync();
  }, [state.status]);
  if (state.status === "loading") return null;
  if (state.status === "error") return <View style={{ flex: 1, justifyContent: "center", backgroundColor: c.canvas }}><Message title="Can’t open iSchoolie" body={state.message} action={<Button label="Try again" onPress={() => void retry()} />} /></View>;
  const base = isDark ? DarkTheme : DefaultTheme;
  return (
    <ThemeProvider value={{ ...base, colors: { ...base.colors, background: c.canvas, card: c.card, text: c.text, border: c.line, primary: c.link } }}>
      <StatusBar style="auto" />
      <Stack screenOptions={{ headerBackButtonDisplayMode: "minimal" }}>
        <Stack.Protected guard={state.status === "in"}>
          <Stack.Screen name="(tabs)" options={{ headerShown: false, title: "Feed" }} />
          <Stack.Screen name="post/[id]" options={{ title: "Post" }} />
          <Stack.Screen name="user/[handle]" options={{ title: "Profile" }} />
          <Stack.Screen name="compose" options={{ title: "New post", presentation: "modal", headerLeft: () => <Close /> }} />
          <Stack.Screen name="auth" options={{ headerShown: false }} />
        </Stack.Protected>
        <Stack.Protected guard={state.status !== "in"}>
          <Stack.Screen name="sign-in" options={{ headerShown: false, title: "Log in" }} />
        </Stack.Protected>
      </Stack>
    </ThemeProvider>
  );
}
