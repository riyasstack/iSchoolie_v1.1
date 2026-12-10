import { Profile } from "@/components/profile";
import { useMe } from "@/lib/session";

export default function Me() {
  const me = useMe();
  return me ? <Profile handle={me.handle} /> : null;
}
