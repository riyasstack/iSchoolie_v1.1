import { useLocalSearchParams } from "expo-router";
import { Profile } from "@/components/profile";

export default function User() {
  const { handle } = useLocalSearchParams<{ handle: string }>();
  return <Profile key={handle} handle={handle} />;
}
