// The production icon, as GitHub shows the Workmoor app, whatever this build's channel.
import appIconUrl from "../../../../assets/prod/workmoor-web-apple-touch-180.png";

export function WorkmoorAppIcon(props: { readonly className?: string }) {
  return <img src={appIconUrl} alt="" className={props.className} />;
}
