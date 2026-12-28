// Words a stranger could borrow trust with in a guest link. A name with one of them as a whole part becomes "group".
// linkName reads 0 as o and 1 as l first. Korean words stand here in Hangul and count in the Latin spelling linkName gives them.

export const TRUSTED_WORDS: readonly string[] = [
  // Banks
  "bank", "banks", "banking", "ebank", "kbank", "kb", "kbbank", "kookmin", "kookminbank", "shinhan", "shinhanbank", "woori", "wooribank", "hanabank", "keb", "nh", "nhbank", "nonghyup", "ibk", "kdb",
  "kakaobank", "tossbank", "citi", "citibank", "hsbc", "barclays", "santander", "wellsfargo", "loan", "loans",
  // Cards and payment
  "card", "cards", "creditcard", "visa", "mastercard", "amex", "bccard", "kbcard", "shinhancard", "samsungcard", "hyundaicard", "lottecard", "pay", "payment", "payments", "billing", "refund", "refunds", "wallet",
  "paypal", "applepay", "googlepay", "samsungpay", "kakaopay", "naverpay", "payco", "toss", "venmo", "revolut",
  // Delivery
  "delivery", "deliveries", "parcel", "parcels", "courier", "shipping", "shipment", "fedex", "dhl", "ups", "usps", "epost", "koreapost", "cjlogistics", "hanjin", "coupang", "coupangeats", "baemin", "yogiyo",
  // Public offices, police, tax
  "gov", "gov24", "government", "ministry", "cityhall", "customs", "immigration", "embassy", "consulate", "prosecutor", "prosecutors", "police", "fbi", "nhis", "nps",
  "tax", "taxes", "hometax", "wetax", "nts", "irs", "hmrc",
  // Login and security
  "login", "logon", "signin", "signup", "password", "passwords", "passwd", "passcode", "verify", "verified", "verification", "auth", "authentication", "otp", "2fa", "security", "secure", "account", "accounts", "recovery", "unlock",
  // Platforms
  "google", "gmail", "youtube", "apple", "icloud", "microsoft", "amazon", "facebook", "instagram", "whatsapp", "telegram", "tiktok", "twitter", "linkedin", "netflix", "ebay", "aliexpress", "temu",
  "kakao", "kakaotalk", "naver", "daum", "samsung", "gmarket", "karrot", "danggeun", "wink", "getwink",
];

export const TRUSTED_KOREAN: readonly string[] = [
  // Banks
  "은행", "뱅크", "뱅킹", "국민은행", "신한은행", "우리은행", "하나은행", "농협", "농협은행", "기업은행", "산업은행", "신협", "수협", "새마을금고", "카카오뱅크", "케이뱅크", "토스뱅크", "저축은행", "대출",
  // Cards and payment
  "카드", "신용카드", "체크카드", "국민카드", "신한카드", "우리카드", "하나카드", "삼성카드", "현대카드", "롯데카드", "비씨카드", "페이", "결제", "송금", "이체", "환불", "환급", "환급금", "토스", "카카오페이", "네이버페이", "삼성페이", "페이코",
  // Delivery
  "택배", "배송", "배달", "우체국", "우체국택배", "대한통운", "한진택배", "롯데택배", "로젠택배", "쿠팡", "쿠팡이츠", "배민", "배달의민족", "요기요",
  // Public offices, police, tax
  "정부", "정부24", "시청", "구청", "군청", "도청", "주민센터", "법원", "검찰", "검찰청", "세관", "관세청", "병무청", "출입국", "대사관", "행정안전부", "보건복지부", "질병관리청", "금융감독원", "금감원", "국민연금", "건강보험", "국민건강보험", "건강보험공단",
  "경찰", "경찰서", "경찰청", "세금", "세무서", "국세청", "홈택스", "위택스",
  // Login and security
  "로그인", "비밀번호", "인증", "인증서", "인증번호", "본인인증", "본인확인", "보안", "계정",
  // Platforms
  "구글", "유튜브", "애플", "마이크로소프트", "아마존", "페이스북", "인스타그램", "텔레그램", "틱톡", "넷플릭스", "카카오", "카카오톡", "카톡", "네이버", "다음카카오", "삼성", "삼성전자", "지마켓", "11번가", "당근", "당근마켓",
];
